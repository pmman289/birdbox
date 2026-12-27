package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestBirdOperationStoppedEvidence(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "ctl")
	const stopped = "Manager=systemd\nLoadState=loaded\nActiveState=inactive\nMainPID=0"
	for _, s := range []string{stopped, strings.Replace(stopped, "inactive", "failed", 1), "Manager=procd\nLoadState=loaded\nActiveState=inactive"} {
		if err := checkBirdStopped(commandResult{ok: true, stdout: s}, socket); err != nil {
			t.Fatal(err)
		}
	}
	for _, out := range []commandResult{
		{stdout: stopped}, {ok: true, stdout: "ActiveState=inactive"},
		{ok: true, stdout: strings.Replace(stopped, "inactive", "active", 1)},
		{ok: true, stdout: strings.Replace(stopped, "loaded", "not-found", 1)},
		{ok: true, stdout: strings.Replace(stopped, "PID=0", "PID=10", 1)},
	} {
		if checkBirdStopped(out, socket) == nil {
			t.Fatal(out)
		}
	}
	if err := os.WriteFile(socket, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if checkBirdStopped(commandResult{ok: true, stdout: stopped}, socket) == nil {
		t.Fatal("stale socket")
	}
	if readOnlyTask(birdRepairMethod) || !drainsOnShutdown(birdRepairMethod) {
		t.Fatal("repair must own exclusive worker")
	}
}

func TestBirdOperationOfflineRepair(t *testing.T) {
	for _, condition := range []string{"restore", "started", "rejected"} {
		t.Run(condition, func(t *testing.T) {
			root := t.TempDir()
			main, generated, socket := filepath.Join(root, "main.conf"), filepath.Join(root, "managed.conf"), filepath.Join(root, "bird.ctl")
			t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
			t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
			t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
			for file, content := range map[string]string{main: fmt.Sprintf("protocol device {}\ninclude %q;\n", generated), generated: "corrupt"} {
				if err := os.WriteFile(file, []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			expect := func(want string) {
				if got, err := os.ReadFile(generated); err != nil || string(got) != want {
					t.Fatal(string(got), err)
				}
			}
			params := map[string]any{"deploymentMode": "include", "mainConfigPath": main, "generatedConfigPath": generated, "baseDirectory": root, "socketPath": socket, "config": "define A = 1;\n"}
			ctx := context.Background()
			running := true
			stopped := func(context.Context, string) error {
				if running {
					return fmt.Errorf("daemon running")
				}
				return nil
			}
			installedChecks := 0
			check := func(_ context.Context, name string, argv []string, _ time.Duration, _ int64, dir string) commandResult {
				if name != "bird" || len(argv) != 3 || !reflect.DeepEqual(argv[:2], []string{"-p", "-c"}) || dir != root {
					t.Fatal("unexpected command")
				}
				if argv[2] == main {
					expect("define A = 1;\n")
					installedChecks++
					if condition == "rejected" {
						return commandResult{stderr: "bad syntax"}
					}
				}
				return commandResult{ok: true}
			}
			run := func(phase string) result {
				params["phase"] = phase
				return repairBirdFiles(ctx, params, main, result{}, stopped, check)
			}
			if got := run("stage"); got.OK || got.Code != "BIRD_CONFIG_BUSY" {
				t.Fatal(got)
			}
			running = false
			if got := run("stage"); !got.OK {
				t.Fatal(got)
			}
			if got := run("apply"); got.OK || got.Code != "INVALID_REPAIR" {
				t.Fatal(got)
			}
			params["deploymentId"] = "repair"
			params["removedResources"] = []any{"define_Test.conf"}
			if got := run("stage"); got.OK || got.Code != "INVALID_REPAIR" {
				t.Fatal(got)
			}
			delete(params, "removedResources")
			if got := run("stage"); !got.OK {
				t.Fatal(got)
			}
			expect("corrupt")
			running = condition == "started"
			got := run("apply")
			if running {
				if got.OK || got.Code != "APPLY_NOT_STARTED" || installedChecks != 0 {
					t.Fatal(got)
				}
				expect("corrupt")
				return
			}
			if installedChecks != 1 || got.OK != (condition == "restore") {
				t.Fatal(got)
			}
			if got.OK {
				expect("define A = 1;\n")
			} else {
				expect("corrupt")
			}
			if got := run("rollback"); !got.OK {
				t.Fatal(got)
			}
			expect("corrupt")
			if installedChecks != 1 {
				t.Fatal("attempted to parse broken original on rollback")
			}
		})
	}
}
