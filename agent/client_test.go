package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func executeTask(ctx context.Context, work task) result {
	return NewClient(Config{}).executeTask(ctx, work)
}

func TestLoadConfigRequiresAllValues(t *testing.T) {
	t.Setenv("BIRDBOX_CONTROLLER_URL", "")
	t.Setenv("BIRDBOX_NODE_ID", "")
	t.Setenv("BIRDBOX_AGENT_TOKEN", "")
	if _, err := loadConfig(); err == nil {
		t.Fatal("expected missing config error")
	}
}

func TestExecuteTaskRejectsUnsupportedMethod(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "unknown", Params: map[string]any{}})
	if result.OK || !strings.Contains(result.Stderr, "unsupported") {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestExecuteTaskRejectsNulCommand(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "legacy.exec", Params: map[string]any{"command": "echo\x00bad"}})
	if result.OK || result.Code != "INVALID_COMMAND" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestLegacyExecIsDisabledUnlessExplicitlyEnabled(t *testing.T) {
	t.Setenv("BIRDBOX_AGENT_LEGACY_EXEC", "")
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "legacy.exec", Params: map[string]any{"command": "printf unsafe"}})
	if result.OK || result.Code != "METHOD_NOT_ALLOWED" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestReadOnlyTaskDeadlinePolicy(t *testing.T) {
	if !readOnlyTask("bird.inspect") || !readOnlyTask("system.interfaces") || readOnlyTask("bird.apply") || readOnlyTask("bird.protocol_state") {
		t.Fatal("unexpected read-only task classification")
	}
}

func TestMutatingTaskHonorsParentCancellation(t *testing.T) {
	t.Setenv("BIRDBOX_AGENT_LEGACY_EXEC", "enabled")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := executeTask(ctx, task{TaskID: "cancelled", NodeID: "n", Method: "legacy.exec", Params: map[string]any{"command": "sleep 1"}})
	if result.OK || result.Code != "TIMEOUT" {
		t.Fatalf("expected cancelled task timeout, got %#v", result)
	}
}

func TestSelfUpgradeHonorsParentCancellation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		<-request.Context().Done()
	}))
	defer server.Close()
	target := filepath.Join(t.TempDir(), "birdbox-agent")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := executeTask(ctx, task{TaskID: "upgrade-cancelled", NodeID: "n", Method: "agent.self_upgrade", Params: map[string]any{
		"url": server.URL, "targetPath": target, "sha256": strings.Repeat("0", 64),
	}})
	if result.OK || result.Code != "DOWNLOAD_FAILED" {
		t.Fatalf("expected cancelled upgrade download, got %#v", result)
	}
}

func TestDeliverResultRetriesTransientFailures(t *testing.T) {
	var attempts int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		attempts++
		if attempts < 3 {
			http.Error(w, "temporary", http.StatusBadGateway)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	}))
	defer server.Close()
	client := NewClient(Config{ControllerURL: server.URL, NodeID: "node", Token: "token"})
	if err := client.deliverResult(context.Background(), &task{TaskID: "retry-result"}, result{TaskID: "retry-result", NodeID: "node", OK: true}); err != nil {
		t.Fatal(err)
	}
	if attempts != 3 {
		t.Fatalf("expected 3 delivery attempts, got %d", attempts)
	}
}

func TestRunPollDoesNotExecuteTaskWithInvalidDeadline(t *testing.T) {
	var received result
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/api/agent/tasks/poll" {
			_ = json.NewEncoder(w).Encode(pollResponse{Task: &task{
				TaskID: "invalid-deadline", NodeID: "node", Method: "legacy.exec",
				Params: map[string]any{"command": "false"}, DeadlineAt: "not-a-timestamp",
			}})
			return
		}
		if request.URL.Path == "/api/agent/tasks/invalid-deadline/result" {
			if err := json.NewDecoder(request.Body).Decode(&received); err != nil {
				t.Errorf("decode result: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		}
		http.NotFound(w, request)
	}))
	defer server.Close()
	client := NewClient(Config{ControllerURL: server.URL, NodeID: "node", Token: "token"})
	if err := client.RunPoll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if received.OK || received.Code != "TASK_INVALID_DEADLINE" {
		t.Fatalf("unexpected invalid-deadline result: %#v", received)
	}
}

func TestRunPollDoesNotExecuteExpiredTask(t *testing.T) {
	var received result
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/api/agent/tasks/poll" {
			_ = json.NewEncoder(w).Encode(pollResponse{Task: &task{
				TaskID: "expired", NodeID: "node", Method: "legacy.exec",
				Params: map[string]any{"command": "false"}, DeadlineAt: time.Now().Add(-time.Second).Format(time.RFC3339Nano),
			}})
			return
		}
		if request.URL.Path == "/api/agent/tasks/expired/result" {
			if err := json.NewDecoder(request.Body).Decode(&received); err != nil {
				t.Errorf("decode result: %v", err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		}
		http.NotFound(w, request)
	}))
	defer server.Close()
	client := NewClient(Config{ControllerURL: server.URL, NodeID: "node", Token: "token"})
	if err := client.RunPoll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if received.OK || received.Code != "TASK_EXPIRED" {
		t.Fatalf("unexpected expired result: %#v", received)
	}
}

func TestExecuteTaskRejectsUnsafeIPRule(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "network.ip_rules", Params: map[string]any{
		"removeRules": []any{},
		"rules":       []any{map[string]any{"priority": float64(10000), "source": "10.0.0.0/8;uname", "table": float64(200)}},
	}})
	if result.OK || result.Code != "INVALID_IP_RULE" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestExecuteTaskRejectsReservedIPRuleTable(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "network.ip_rules", Params: map[string]any{
		"removeRules": []any{},
		"rules":       []any{map[string]any{"priority": float64(10000), "source": "10.0.0.0/8", "table": float64(254)}},
	}})
	if result.OK || result.Code != "INVALID_IP_RULE" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestExecuteTaskRejectsGatewayRuleOutsideMainTable(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "network.ip_rules", Params: map[string]any{
		"removeRules": []any{},
		"rules":       []any{map[string]any{"priority": float64(9000), "destination": "192.0.2.1/32", "table": float64(200)}},
	}})
	if result.OK || result.Code != "INVALID_IP_RULE" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestExecuteTaskRejectsUnsafeGatewayDestination(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "network.ip_rules", Params: map[string]any{
		"removeRules": []any{},
		"rules":       []any{map[string]any{"priority": float64(9000), "destination": "192.0.2.1;uname/32", "table": float64(254)}},
	}})
	if result.OK || result.Code != "INVALID_IP_RULE" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestExecuteTaskRejectsMismatchedIPRuleKind(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "network.ip_rules", Params: map[string]any{
		"removeRules": []any{},
		"rules":       []any{map[string]any{"priority": float64(9000), "kind": "gateway", "source": "192.0.2.0/24", "table": float64(200)}},
	}})
	if result.OK || result.Code != "INVALID_IP_RULE" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestExecuteTaskRejectsMappedIPv6IPRule(t *testing.T) {
	result := executeTask(context.Background(), task{TaskID: "t", NodeID: "n", Method: "network.ip_rules", Params: map[string]any{
		"removeRules": []any{},
		"rules":       []any{map[string]any{"priority": float64(10000), "source": "::ffff:192.0.2.0/120", "table": float64(200)}},
	}})
	if result.OK || result.Code != "INVALID_IP_RULE" {
		t.Fatalf("unexpected result: %#v", result)
	}
}

func TestUpgradeTaskDefersRestartUntilAfterResultDelivery(t *testing.T) {
	payload := []byte("fake release data")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		_, _ = w.Write(payload)
	}))
	defer server.Close()
	sum := sha256.Sum256(payload)
	target := filepath.Join(t.TempDir(), "birdbox-agent")
	r := NewClient(Config{}).upgradeTask(context.Background(), task{
		TaskID: "upgrade", NodeID: "node", Method: "agent.self_upgrade",
		Params: map[string]any{"url": server.URL, "sha256": hex.EncodeToString(sum[:]), "targetPath": target, "service": "birdbox-agent", "version": "test"},
	}, result{}, func(context.Context, string) error { return nil })
	if !r.OK || r.restartService != "birdbox-agent" {
		t.Fatalf("upgrade should defer service restart: %#v", r)
	}
}

type controllerTransport func(*http.Request) (*http.Response, error)

func (transport controllerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return transport(r)
}

func TestRunPollHonorsDeadlineWhileDeliveringResult(t *testing.T) {
	deadline := time.Now().Add(2 * time.Second).UTC()
	client := NewClient(Config{NodeID: "node", ControllerURL: "http://controller.test"})
	posted := false
	transport := controllerTransport(func(req *http.Request) (*http.Response, error) {
		var response string
		if req.URL.Path == "/api/agent/tasks/poll" {
			payload, err := json.Marshal(pollResponse{Task: &task{
				TaskID: "bounded", NodeID: "node", Method: "system.info", DeadlineAt: deadline.Format(time.RFC3339Nano),
			}})
			if err != nil {
				t.Fatal(err)
			}
			response = string(payload)
		} else {
			posted = true
			if got, ok := req.Context().Deadline(); !ok || got.After(deadline) {
				t.Fatalf("delivery deadline %v must not exceed task deadline %v", got, deadline)
			}
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(response))}, nil
	})
	client.http.Transport, client.upload.Transport = transport, transport
	if err := client.RunPoll(context.Background()); err != nil || !posted {
		t.Fatalf("result not posted: %v", err)
	}
}

func TestRunPollRejectsTaskWithMismatchedIdentity(t *testing.T) {
	for _, invalid := range []task{{TaskID: "foreign", NodeID: "different"}, {TaskID: "", NodeID: "node"}, {TaskID: "not/an/id", NodeID: "node"}} {
		client := NewClient(Config{NodeID: "node", ControllerURL: "http://controller.test"})
		transport := controllerTransport(func(req *http.Request) (*http.Response, error) {
			if req.URL.Path != "/api/agent/tasks/poll" {
				t.Fatalf("unexpected request %s", req.URL.Path)
			}
			invalid.DeadlineAt = time.Now().Add(time.Minute).Format(time.RFC3339Nano)
			invalid.Method = "system.info"
			payload, err := json.Marshal(pollResponse{Task: &invalid})
			if err != nil {
				t.Fatal(err)
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(payload)))}, nil
		})
		client.http.Transport, client.upload.Transport = transport, transport
		if err := client.RunPoll(context.Background()); err == nil {
			t.Fatalf("accepted invalid task %v", invalid)
		}
	}
}

func TestControllerRedirectsPreserveOriginAndMethod(t *testing.T) {
	for _, tc := range []struct {
		location string
		status   int
		follow   bool
	}{
		{"/rpc/register", 307, true}, {"https://other.test/rpc", 307, false}, {"http://controller.test/rpc", 307, false},
		{"https://controller.test:8443/rpc", 308, false}, {"/login", 302, false},
	} {
		t.Run(tc.location, func(t *testing.T) {
			calls := 0
			client := NewClientWithTransport(Config{ControllerURL: "https://controller.test", Token: "test-token"}, controllerTransport(func(req *http.Request) (*http.Response, error) {
				calls++
				if calls == 1 {
					return &http.Response{StatusCode: tc.status, Header: http.Header{"Location": {tc.location}}, Body: http.NoBody}, nil
				}
				if req.Method != "POST" || req.URL.Host != "controller.test" || req.URL.Scheme != "https" || req.Header.Get("Authorization") != "Bearer test-token" {
					t.Error("registration sent to an unexpected destination")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			}))
			err := client.Register(context.Background(), "test")
			if tc.follow && (err != nil || calls != 2) || !tc.follow && (err == nil || calls != 1) {
				t.Errorf("calls=%d err=%v", calls, err)
			}
		})
	}
}

func TestReleaseRedirectRefusesDowngrade(t *testing.T) {
	secure, _ := http.NewRequest("GET", "https://controller.test/file", nil)
	insecure, _ := http.NewRequest("GET", "http://mirror.test/file", nil)
	if releaseRedirect(insecure, []*http.Request{secure}) == nil {
		t.Fatal("HTTPS downgrade followed")
	}
	if err := releaseRedirect(secure, []*http.Request{insecure}); err != nil {
		t.Fatal(err)
	}
}
