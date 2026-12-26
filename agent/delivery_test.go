package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

func testResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}
}

func TestDeliveryConfirmationBeforeExecution(t *testing.T) {
	for _, scenario := range []string{"accepted", "stale", "legacy", "retry", "unauthorized", "missing receipt"} {
		t.Run(scenario, func(t *testing.T) {
			const poll, heartbeat, upload = "/api/agent/tasks/poll", "/api/agent/heartbeat", "/api/agent/tasks/test/result"
			deadline := time.Now().Add(10 * time.Second).UTC()
			offered := task{TaskID: "test", NodeID: "node", DeliveryID: "first", Method: "system.info", DeadlineAt: deadline.Format(time.RFC3339Nano)}
			if scenario == "legacy" {
				offered.DeliveryID = ""
			}
			var paths []string
			var receipt, uploaded []byte
			client := NewClientWithTransport(Config{ControllerURL: "https://controller.test", NodeID: "node", Token: "fixture"}, controllerTransport(func(req *http.Request) (*http.Response, error) {
				paths = append(paths, req.URL.Path)
				input, err := io.ReadAll(req.Body)
				if err != nil {
					t.Fatal(err)
				}
				if req.Header.Get("Cache-Control") != "no-store" || req.Header.Get("Authorization") != "Bearer fixture" {
					t.Fatal("unexpected headers")
				}
				if req.URL.Path != poll {
					if bound, ok := req.Context().Deadline(); !ok || bound.After(deadline) {
						t.Fatal("POST outlived task deadline")
					}
				}
				switch req.URL.Path {
				case poll:
					var data map[string]any
					if err := json.Unmarshal(input, &data); err != nil || data["deliveryAck"] != true {
						t.Fatal("missing opt-in")
					}
					dataBytes, err := json.Marshal(pollResponse{Task: &offered})
					if err != nil {
						t.Fatal(err)
					}
					return testResponse(200, string(dataBytes)), nil
				case heartbeat:
					var ack map[string]string
					if err := json.Unmarshal(input, &ack); err != nil || !reflect.DeepEqual(ack, map[string]string{"nodeId": "node", "taskId": "test", "deliveryId": "first"}) {
						t.Fatalf("invalid confirmation %v", ack)
					}
					if scenario == "unauthorized" {
						return testResponse(401, "denied"), nil
					}
					if scenario == "stale" {
						return testResponse(200, `{"ok":true,"accepted":false}`), nil
					}
					if scenario == "missing receipt" {
						return testResponse(200, `{"ok":true}`), nil
					}
					if scenario == "retry" {
						if receipt == nil {
							receipt = input
							return nil, errors.New("receipt interrupted")
						}
						if !reflect.DeepEqual(receipt, input) {
							t.Fatal("changed confirmation")
						}
					}
				case upload:
					var result result
					if err := json.Unmarshal(input, &result); err != nil || !result.OK || result.NodeID != "node" || result.TaskID != "test" || result.DeliveryID != offered.DeliveryID {
						t.Fatalf("invalid result %+v", result)
					}
					if scenario == "legacy" {
						return testResponse(200, ""), nil
					}
					if scenario == "retry" {
						if uploaded == nil {
							uploaded = input
							return testResponse(502, "unavailable"), nil
						}
						if !reflect.DeepEqual(input, uploaded) {
							t.Fatal("changed retry payload")
						}
					}
				default:
					t.Fatalf("unexpected route: %s", req.URL.Path)
				}
				return testResponse(200, `{"ok":true,"accepted":true}`), nil
			}))
			err := client.RunPoll(context.Background())
			expected := []string{poll, heartbeat, upload}
			switch scenario {
			case "legacy":
				expected = []string{poll, upload}
			case "stale", "unauthorized":
				expected = []string{poll, heartbeat}
			case "retry":
				expected = []string{poll, heartbeat, heartbeat, upload, upload}
			case "missing receipt":
				expected = []string{poll, heartbeat, heartbeat, heartbeat}
			}
			if !reflect.DeepEqual(expected, paths) || (err != nil) != (scenario == "unauthorized" || scenario == "missing receipt") {
				t.Fatalf("paths=%v, error=%v", paths, err)
			}
		})
	}
}

func TestPollingRejectsMalformedSuccessfulResponses(t *testing.T) {
	for _, body := range []string{"", "{}", "null", "[]", "proxy error", `{"ok":true}`, `{"task":{"nodeId":"n","taskId":"task1","method":"invalid\nname"}}`} {
		client := NewClientWithTransport(Config{ControllerURL: "https://controller.test", NodeID: "n"}, controllerTransport(func(req *http.Request) (*http.Response, error) {
			if req.URL.Path != "/api/agent/tasks/poll" {
				t.Fatal("malformed task reached executor")
			}
			return testResponse(200, body), nil
		}))
		if err := client.RunPoll(context.Background()); err == nil {
			t.Errorf("accepted malformed poll %q", body)
		}
	}
}

func TestRetryPolicyNeverExceedsDeadlineOrRetriesPermanentErrors(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for input, want := range map[string]time.Duration{"7": 7 * time.Second, "300": 30 * time.Second, "-4": 0, "n/a": 0, now.Add(8 * time.Second).Format(http.TimeFormat): 8 * time.Second} {
		if delay := retryAfter(input, now); delay != want {
			t.Errorf("%s => %s, want %s", input, delay, want)
		}
	}
	for _, status := range []int{301, 400, 401, 403, 413, 429, 503} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			attempts := 0
			client := NewClientWithTransport(Config{ControllerURL: "https://controller.test", NodeID: "n"}, controllerTransport(func(req *http.Request) (*http.Response, error) {
				attempts++
				response := testResponse(status, "sensitive diagnostic")
				if status == 429 || status == 503 {
					response.Header.Set("Retry-After", "12")
				}
				return response, nil
			}))
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			err := client.deliverResult(ctx, &task{TaskID: "test", NodeID: "n"}, result{})
			if err == nil || strings.Contains(err.Error(), "sensitive") || attempts != 1 {
				t.Fatalf("unexpected attempts=%d err=%v", attempts, err)
			}
		})
	}
}

func TestExecutionShutdownGrace(t *testing.T) {
	for _, tc := range []struct {
		method string
		drain  bool
	}{
		{"bird.inspect", false},
		{"bird.stage", false},
		{"agent.self_upgrade", false},
		{"network.ip_rules.inspect", false},
		{"bird.apply", true},
		{"bird.rollback", true},
		{"network.ip_rules", true},
		{"network.ip_rules.transaction", true},
	} {
		t.Run(tc.method, func(t *testing.T) {
			ctx, stop := context.WithCancel(context.Background())
			work, release := executionContext(ctx, tc.method, 75*time.Millisecond)
			defer release()
			stop()
			if tc.drain != (work.Err() == nil) {
				t.Fatal("unexpected signal handling")
			}
			select {
			case <-work.Done():
			case <-time.After(time.Second):
				t.Fatal("task did not drain")
			}

			late, finish := executionContext(ctx, tc.method, time.Minute)
			defer finish()
			if !errors.Is(late.Err(), context.Canceled) {
				t.Fatal("shutdown admitted a new task")
			}

			bounded, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			task, done := executionContext(bounded, tc.method, time.Minute)
			defer done()
			deadline, _ := bounded.Deadline()
			if bound, ok := task.Deadline(); !ok || !bound.Equal(deadline) {
				t.Fatal("grace extended the controller deadline")
			}
		})
	}
}

func TestLoadConfigRejectsBrokenFlagsAndPorts(t *testing.T) {
	t.Setenv("BIRDBOX_NODE_ID", "fixture-node")
	t.Setenv("BIRDBOX_AGENT_TOKEN", "test-token")
	t.Setenv("BIRDBOX_AGENT_REQUIRE_HTTPS", "false")
	for _, raw := range []string{"https://controller.test:0", "https://[::1]:65536"} {
		t.Setenv("BIRDBOX_CONTROLLER_URL", raw)
		if _, err := loadConfig(); err == nil {
			t.Fatalf("accepted invalid URL %s", raw)
		}
	}
	t.Setenv("BIRDBOX_CONTROLLER_URL", "http://controller.test")
	t.Setenv("BIRDBOX_AGENT_REQUIRE_HTTPS", "treu")
	if _, err := loadConfig(); err == nil {
		t.Fatal("accepted malformed HTTPS flag")
	}
	t.Setenv("BIRDBOX_AGENT_REQUIRE_HTTPS", "false")
	t.Setenv("BIRDBOX_AGENT_TOKEN", "not\na-token")
	if _, err := loadConfig(); err == nil || strings.Contains(err.Error(), "a-token") {
		t.Fatal("credential not rejected safely")
	}
}
