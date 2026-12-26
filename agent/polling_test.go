package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestReadConcurrencyBoundAndSerialMutations(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	tasks := make(chan *task)
	started := make(chan string, 4)
	completed := make(chan error, 1)
	releaseRead, releaseWrite := make(chan struct{}), make(chan struct{})
	var active, maximum atomic.Int32
	poll := func(ctx context.Context) (*task, error) {
		select {
		case pending := <-tasks:
			return pending, nil
		case <-ctx.Done():
			return nil, nil
		}
	}
	run := func(ctx context.Context, pending *task) error {
		count := active.Add(1)
		defer active.Add(-1)
		for prev := maximum.Load(); count > prev; prev = maximum.Load() {
			if maximum.CompareAndSwap(prev, count) {
				break
			}
		}
		started <- pending.Method
		var release <-chan struct{}
		switch pending.Method {
		case "bird.inspect": // The first read stays active until shutdown.
		case "bird.protocol":
			release = releaseRead
		case "bird.stage":
			release = releaseWrite
		case "bird.apply":
			return nil
		}
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil
	}
	go func() { completed <- runPolling(ctx, poll, run) }()
	send := func(method string) {
		t.Helper()
		select {
		case tasks <- &task{Method: method}:
		case <-ctx.Done():
			t.Fatal("poll stalled before", method)
		}
		select {
		case actual := <-started:
			if actual != method {
				t.Fatalf("started %s instead of %s", actual, method)
			}
		case <-ctx.Done():
			t.Fatal("task did not start", method)
		}
	}
	assertNoPoll := func() {
		t.Helper()
		select {
		case tasks <- &task{Method: "bird.rollback"}:
			t.Fatal("Agent accepted another task while at capacity or switching files")
		case <-time.After(10 * time.Millisecond):
		}
	}

	send("bird.inspect")
	send("bird.protocol")
	assertNoPoll()
	close(releaseRead)
	send("bird.stage")
	assertNoPoll()
	close(releaseWrite)
	send("bird.apply")
	cancel()
	select {
	case err := <-completed:
		if err != nil || maximum.Load() != 2 || active.Load() != 0 {
			t.Fatalf("unexpected concurrency or undrained readers: maximum=%d active=%d err=%v", maximum.Load(), active.Load(), err)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown did not drain outstanding readers")
	}
}

func TestHeartbeatCancellationIsLimitedToDiscardableWork(t *testing.T) {
	for _, method := range []string{"bird.stage", "bird.routes", "bird.apply", "bird.rollback", "network.ip_rules", "network.ip_rules.transaction", "agent.self_upgrade"} {
		t.Run(method, func(t *testing.T) {
			ctx, stop := context.WithTimeout(context.Background(), time.Second)
			defer stop()
			taskCtx, cancel := context.WithCancelCause(ctx)
			defer cancel(nil)
			heartbeat, end := context.WithCancel(taskCtx)
			defer end()
			allow := method == "bird.stage" || method == "bird.routes"
			client := NewClient(Config{NodeID: "node", ControllerURL: "http://controller.test"})
			calls := 0
			client.http.Transport = controllerTransport(func(req *http.Request) (*http.Response, error) {
				var payload map[string]string
				if err := json.NewDecoder(req.Body).Decode(&payload); err != nil {
					t.Fatal(err)
				}
				if payload["nodeId"] != "node" || (payload["taskId"] == "task-1") != allow {
					t.Fatalf("unexpected heartbeat for %s: %v", method, payload)
				}
				calls++
				body := `{"ok":true}` // Legacy controllers don't report cancellation.
				if calls >= 2 {
					body = `{"ok":true,"cancelled":true}`
				}
				if calls >= 3 {
					end()
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			client.taskHeartbeats(heartbeat, &task{Method: method, TaskID: "task-1"}, cancel, time.Millisecond)
			if ctx.Err() != nil || allow != errors.Is(context.Cause(taskCtx), errTaskNotNeeded) {
				t.Fatalf("wrong cancellation for %s: %v", method, context.Cause(taskCtx))
			}
			if (allow && calls != 2) || (!allow && calls != 3) {
				t.Fatalf("unexpected heartbeat count for %s: %d", method, calls)
			}
		})
	}
}

func TestServeRetriesPollWithoutRegisteringOnTransientFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	const register = "/api/agent/register"
	const poll = "/api/agent/tasks/poll"
	steps := []struct {
		path   string
		status int
		body   string
	}{
		{register, 200, "{}"},
		{poll, 520, "temporary proxy response"},
		{poll, 0, "connection reset"},
		{poll, 409, `{"code":"UNRELATED"}`},
		{poll, 503, "unavailable"},
		{poll, 502, "bad gateway"},
		{poll, 429, "too many requests"},
		{poll, 503, "unavailable"},
		{poll, 200, `{"task":null}`},
		{poll, 401, "credentials expired"},
		{register, 401, "credentials expired"},
		{register, 200, "{}"},
		{poll, 409, `{"code":"AGENT_REGISTRATION_REQUIRED"}`},
		{register, 200, "{}"},
		{poll, 409, `{"code":"AGENT_REGISTRATION_REPLACED"}`},
		{register, 200, "{}"},
		{poll, 200, `{"task":null}`},
	}
	client := NewClient(Config{NodeID: "node", ControllerURL: "http://controller.test"})
	client.http.Transport = controllerTransport(func(req *http.Request) (*http.Response, error) {
		if len(steps) == 0 || steps[0].path != req.URL.Path {
			t.Fatalf("unexpected request %s, remaining=%d", req.URL.Path, len(steps))
		}
		step := steps[0]
		steps = steps[1:]
		if step.status == 0 {
			return nil, errors.New(step.body)
		}
		if len(steps) == 0 {
			cancel()
		}
		return &http.Response{StatusCode: step.status, Body: io.NopCloser(strings.NewReader(step.body))}, nil
	})
	delays := []int{1, 2, 4, 8, 16, 30, 30, 1, 2, 4, 8}
	client.serve(ctx, "test", func(_ context.Context, d time.Duration) bool {
		if len(delays) == 0 || d != time.Duration(delays[0])*time.Second {
			t.Fatalf("retry delay %s, expected delays %v", d, delays)
		}
		delays = delays[1:]
		return true
	})
	if len(steps) != 0 || len(delays) != 0 {
		t.Fatalf("polling stopped prematurely: %d steps left, delays %v", len(steps), delays)
	}
}

func TestControllerErrorOmitsEchoedCredentials(t *testing.T) {
	c := NewClient(Config{NodeID: "node", ControllerURL: "http://controller.test", Token: "fixture-test-token"})
	c.http.Transport = controllerTransport(func(req *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 502, Body: io.NopCloser(strings.NewReader(req.Header.Get("Authorization")))}, nil
	})
	err := c.Register(context.Background(), "test")
	if err == nil || !strings.Contains(err.Error(), "502") || strings.Contains(err.Error(), c.cfg.Token) {
		t.Fatalf("unsafe controller error: %v", err)
	}
}
