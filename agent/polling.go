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
	retry := func(err error) bool {
		if ctx.Err() != nil {
			return false
		}
		if errors.Is(err, ErrUnauthorized) || errors.Is(err, errRegistrationRequired) {
			registered = false
		}
		delay := backoff
		var rejected *controllerError
		if errors.As(err, &rejected) {
			delay = max(delay, rejected.retryAfter)
		}
		log.Printf("controller request failed registered=%t retry_in=%s error=%v", registered, delay, err)
		backoff = min(2*backoff, 30*time.Second)
		return wait(ctx, delay)
	}
	// Keep outstanding reads running through a proxy failure. A slow reader
	// must not delay the next successful poll or a queued rollback.
	poll := func(ctx context.Context) (*task, error) {
		for ctx.Err() == nil {
			var err error
			if !registered {
				err = c.Register(ctx, version)
				registered = err == nil
			}
			if registered {
				var t *task
				started := time.Now()
				t, err = c.pollTask(ctx)
				if err == nil {
					backoff = time.Second
					// Crash loops and misconfigured proxies can send immediate idle
					// responses. Preserve the usual long-poll latency in the good case.
					if remaining := 250*time.Millisecond - time.Since(started); t == nil && remaining > 0 {
						sleepContext(ctx, remaining)
					}
					return t, nil
				}
			}
			if !retry(err) {
				return nil, err
			}
		}
		return nil, ctx.Err()
	}
	run := func(ctx context.Context, t *task) error {
		taskCtx, stop := executionContext(ctx, t.Method, 8*time.Second)
		defer stop()
		err := c.runTask(taskCtx, t)
		// Only the poll goroutine owns registration and retry state. Read-only
		// work may be concurrent and never changes these variables.
		if err != nil && !readOnlyTask(t.Method) && retry(err) {
			return nil
		}
		return err
	}
	if err := runPolling(ctx, poll, run); err != nil && ctx.Err() == nil {
		log.Printf("agent polling stopped error=%v", err)
	}
}

func drainsOnShutdown(method string) bool {
	switch method {
	case birdControlMethod, birdRepairMethod, "bird.apply", "bird.rollback", "network.ip_rules", ruleTransactionMethod:
		return true
	default:
		return false
	}
}

// Let a file or rule switch already in progress finish on SIGTERM. Deadlines
// from the controller and parent remain hard bounds. Disposable work and
// downloads are cancelled immediately.
func executionContext(parent context.Context, method string, grace time.Duration) (context.Context, context.CancelFunc) {
	if parent.Err() != nil || !drainsOnShutdown(method) {
		return context.WithCancel(parent)
	}
	base := context.WithoutCancel(parent)
	var ctx context.Context
	var cancel context.CancelFunc
	if deadline, ok := parent.Deadline(); ok {
		ctx, cancel = context.WithDeadline(base, deadline)
	} else {
		ctx, cancel = context.WithCancel(base)
	}
	stop := context.AfterFunc(parent, func() {
		if sleepContext(ctx, grace) {
			cancel()
		}
	})
	return ctx, func() { stop(); cancel() }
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
		if ctx.Err() != nil {
			return nil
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
			// A slow previous heartbeat can leave both the tick and the
			// cancellation ready. Do not send again after shutdown.
			if ctx.Err() != nil {
				return
			}
			var heartbeat struct {
				Cancelled bool `json:"cancelled"`
			}
			requestCtx, stop := context.WithTimeout(ctx, 3*time.Second)
			err := c.request(requestCtx, http.MethodPost, "/api/agent/heartbeat", payload, &heartbeat)
			stop()
			if cancellable && errors.Is(err, ErrUnauthorized) {
				cancel(errTaskNotNeeded)
				return
			}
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
