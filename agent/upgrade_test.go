package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestWriteReleaseBoundsAndVerifiesStream(t *testing.T) {
	for _, tc := range []struct{ data, want string }{
		{"data", ""}, {"data-extra", "DOWNLOAD_FAILED"}, {"diff", "CHECKSUM_FAILED"}, {"", "CHECKSUM_FAILED"},
	} {
		t.Run(tc.data, func(t *testing.T) {
			tmp, err := os.CreateTemp(t.TempDir(), "release-")
			if err != nil {
				t.Fatal(err)
			}
			code, err := writeRelease(tmp, strings.NewReader(tc.data), fmt.Sprintf("%x", sha256.Sum256([]byte("data"))), 4)
			if code != tc.want || (err == nil) != (code == "") {
				t.Fatalf("code=%q err=%v", code, err)
			}
			// Go 1.22 does not wrap os.ErrClosed from Stat. A second Close
			// reports os.ErrClosed and also releases the handle on regression.
			if err := tmp.Close(); !errors.Is(err, os.ErrClosed) {
				t.Fatalf("release must be closed before probing: %v", err)
			}
		})
	}
}

func TestUpgradeInstallsOnlyVerifiedCandidate(t *testing.T) {
	const payload = "new release"
	for _, tc := range []struct {
		mode   string
		want   any
		probes int
	}{
		{"success", nil, 1}, {"failed probe", "INSTALL_FAILED", 1}, {"cancel before publishing", "TIMEOUT", 1},
		{"bad digest", "CHECKSUM_FAILED", 0}, {"oversized", "DOWNLOAD_FAILED", 0}, {"partial response", "DOWNLOAD_FAILED", 0},
		{"backup failure", "INSTALL_FAILED", 1}, {"insecure download", "INVALID_UPGRADE", 0}, {"invalid service", "INVALID_UPGRADE", 0},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			dir := t.TempDir()
			target := filepath.Join(dir, "agent")
			backup := target + ".prev"
			if err := os.WriteFile(target, []byte("current"), 0755); err != nil {
				t.Fatal(err)
			}
			previous := backup
			if tc.mode == "backup failure" {
				if err := os.Mkdir(backup, 0700); err != nil {
					t.Fatal(err)
				}
				previous = filepath.Join(backup, "keep")
			}
			if err := os.WriteFile(previous, []byte("older"), 0755); err != nil {
				t.Fatal(err)
			}
			transport := controllerTransport(func(req *http.Request) (*http.Response, error) {
				if req.Header.Get("Authorization") != "" || req.URL.Host != "mirror.test" {
					t.Errorf("unexpected release request")
				}
				response := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(payload)), ContentLength: -1}
				if tc.mode == "oversized" {
					response.ContentLength = maxUpgradeBytes + 1
				}
				if tc.mode == "partial response" {
					response.StatusCode = 206
				}
				return response, nil
			})
			client := NewClientWithTransport(Config{RequireHTTPS: true, Token: "test"}, transport)
			params := map[string]any{"url": "https://mirror.test/new", "targetPath": target, "sha256": fmt.Sprintf("%x", sha256.Sum256([]byte(payload))), "service": "birdbox-agent"}
			switch tc.mode {
			case "insecure download":
				params["url"] = "http://mirror.test/new"
			case "invalid service":
				params["service"] = "--invalid"
			case "bad digest":
				params["sha256"] = strings.Repeat("0", 64)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			probes := 0
			got := client.upgradeTask(ctx, task{Params: params}, result{}, func(_ context.Context, path string) error {
				probes++
				if candidate, err := os.ReadFile(path); err != nil || string(candidate) != payload {
					t.Fatalf("unexpected release data: %v", err)
				}
				if tc.mode == "failed probe" {
					return errors.New("incompatible platform")
				}
				if tc.mode == "cancel before publishing" {
					cancel()
				}
				return nil
			})
			if got.Code != tc.want || got.OK != (tc.want == nil) || probes != tc.probes || (got.restartService != "") != got.OK {
				t.Fatalf("result=%#v probes=%d", got, probes)
			}
			current, prev := "current", "older"
			if got.OK {
				if receipt, ok := got.Result.(map[string]any); !ok || receipt["stage"] != "replaced" {
					t.Fatalf("expected a file replacement receipt, got %#v", got.Result)
				}
				current, prev = payload, current
			}
			for path, want := range map[string]string{target: current, previous: prev} {
				if data, err := os.ReadFile(path); err != nil || string(data) != want {
					t.Errorf("%s = %q, %v; want %q", path, data, err, want)
				}
			}
			if files, err := os.ReadDir(dir); err != nil || len(files) != 2 {
				t.Fatalf("staging files leaked: %v (%v)", files, err)
			}
		})
	}
}

func TestRestartOpenWrtOnlyWithMissingWrapperAndKnownService(t *testing.T) {
	for _, name := range []string{"birdbox-agent", "custom-service"} {
		var calls []string
		err := restartAgentService(context.Background(), name, func(ctx context.Context, command string, args ...string) error {
			calls = append(calls, command+" "+strings.Join(args, " "))
			if command == "/etc/init.d/birdbox-agent" {
				return nil
			}
			return &exec.Error{Name: command, Err: exec.ErrNotFound}
		})
		want := []string{"systemctl restart " + name, "service " + name + " restart"}
		if name == "birdbox-agent" {
			want = append(want, "/etc/init.d/birdbox-agent restart")
		}
		if !reflect.DeepEqual(calls, want) || (err == nil) != (name == "birdbox-agent") {
			t.Errorf("calls=%v err=%v", calls, err)
		}
	}
}

func TestRestartAgentSharesDeadlineAndStopsWhenCancelled(t *testing.T) {
	for _, mode := range []string{"empty", "systemd", "fallback", "cancelled", "failed"} {
		t.Run(mode, func(t *testing.T) {
			service := "birdbox-agent"
			if mode == "empty" {
				service = ""
			}
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			var deadline time.Time
			var calls []string
			err := restartAgentService(parent, service, func(ctx context.Context, name string, args ...string) error {
				until, ok := ctx.Deadline()
				if !ok || time.Until(until) > 30*time.Second || (!deadline.IsZero() && deadline != until) {
					t.Fatal("missing or inconsistent restart deadline")
				}
				deadline = until
				calls = append(calls, name+" "+strings.Join(args, " "))
				if mode == "cancelled" {
					cancel()
				}
				if mode == "systemd" || (mode == "fallback" && name == "service") {
					return nil
				}
				return errors.New("failed")
			})
			var want []string
			if mode != "empty" {
				want = append(want, "systemctl restart birdbox-agent")
			}
			if mode == "fallback" || mode == "failed" {
				want = append(want, "service birdbox-agent restart")
			}
			if !reflect.DeepEqual(calls, want) || (err != nil) != (mode == "failed" || mode == "cancelled") || (mode == "cancelled" && !errors.Is(err, context.Canceled)) {
				t.Errorf("calls=%v err=%v", calls, err)
			}
		})
	}
}
