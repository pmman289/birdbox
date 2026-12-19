package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"
)

// The controller keeps the Agent's registration across transient transport
// errors. Only a successful poll resets backoff, so a proxy serving register
// but failing poll cannot put the Agent in a tight re-registration loop.
func (c *Client) serve(ctx context.Context, version string, wait func(context.Context, time.Duration) bool) {
	registered := false
	backoff := time.Second
	poll := func(ctx context.Context) (*task, error) {
		t, err := c.pollTask(ctx)
		if err == nil {
			backoff = time.Second
		}
		return t, err
	}
	for ctx.Err() == nil {
		var err error
		if !registered {
			err = c.Register(ctx, version)
			registered = err == nil
		}
		if registered {
			err = runPolling(ctx, poll, c.runTask)
			if errors.Is(err, ErrUnauthorized) || errors.Is(err, errRegistrationRequired) {
				registered = false
			}
		}
		if ctx.Err() != nil || err == nil {
			return
		}
		log.Printf("controller request failed registered=%t retry_in=%s error=%v", registered, backoff, err)
		if !wait(ctx, backoff) {
			return
		}
		backoff = min(2*backoff, 30*time.Second)
	}
}

// One long poll per Agent. A slow read (including its result upload) may
// overlap a second task. Every mutation runs on the poll loop itself, so
// stages, applies and rollbacks are serialized even after a broker timeout.
const maxConcurrentTasks = 2

func runPolling(ctx context.Context, poll func(context.Context) (*task, error), run func(context.Context, *task) error) error {
	slots := make(chan struct{}, maxConcurrentTasks)
	var readers sync.WaitGroup
	defer readers.Wait()
	for ctx.Err() == nil {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return nil
		}
		next, err := poll(ctx)
		if err != nil {
			return err
		}
		if next == nil || !readOnlyTask(next.Method) {
			<-slots
			if next != nil {
				if err := run(ctx, next); err != nil {
					return err
				}
			}
			continue
		}
		readers.Add(1)
		go func(t *task) {
			defer readers.Done()
			defer func() { <-slots }()
			// The long poll owns registration and backoff. An individual
			// failed read must not interrupt an active configuration switch.
			if err := run(ctx, t); err != nil && ctx.Err() == nil {
				log.Printf("agent read failed task_id=%s error=%v", t.TaskID, err)
			}
		}(next)
	}
	return nil
}

var errTaskNotNeeded = errors.New("controller no longer needs the task")

func cancellableTask(method string) bool {
	return readOnlyTask(method) || method == "bird.stage" || method == "bird.validate"
}

func (c *Client) taskHeartbeats(ctx context.Context, t *task, cancel context.CancelCauseFunc, interval time.Duration) {
	payload := map[string]string{"nodeId": c.cfg.NodeID}
	// Staging may write a temporary candidate, but never switches live files.
	// A lost HTTP client must never interrupt an apply, rollback, or upgrade.
	cancellable := cancellableTask(t.Method)
	if cancellable {
		payload["taskId"] = t.TaskID
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			var heartbeat struct {
				Cancelled bool `json:"cancelled"`
			}
			err := c.request(ctx, http.MethodPost, "/api/agent/heartbeat", payload, &heartbeat)
			if err != nil {
				if ctx.Err() == nil {
					log.Printf("agent heartbeat failed while running task node_id=%s error=%v", c.cfg.NodeID, err)
				}
				continue
			}
			if cancellable && heartbeat.Cancelled {
				cancel(errTaskNotNeeded)
				return
			}
		}
	}
}
