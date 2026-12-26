package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

type taskReceipt struct {
	OK       bool  `json:"ok"`
	Accepted *bool `json:"accepted"`
}

const maxResultBytes = 20 * 1024 * 1024

// The Agent has not started work until the controller confirms this exact
// delivery. Retrying this POST never acquires a different task.
func (c *Client) confirmDelivery(ctx context.Context, t *task) error {
	payload, err := json.Marshal(map[string]string{
		"nodeId": c.cfg.NodeID, "taskId": t.TaskID, "deliveryId": t.DeliveryID,
	})
	if err != nil {
		return err
	}
	return c.sendWithReceipt(ctx, "/api/agent/heartbeat", payload, 2500*time.Millisecond, true)
}

func resultPayload(t *task, r result) ([]byte, error) {
	r.TaskID, r.NodeID, r.DeliveryID = t.TaskID, t.NodeID, t.DeliveryID
	var data bytes.Buffer
	encoder := json.NewEncoder(&data)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(r); err != nil {
		return nil, err
	}
	if data.Len() <= maxResultBytes {
		return data.Bytes(), nil
	}
	// Escaped bytes can expand even after text truncation. Report a real
	// failure instead of repeatedly uploading a permanently rejected body.
	return json.Marshal(result{
		TaskID: t.TaskID, NodeID: t.NodeID, DeliveryID: t.DeliveryID,
		Stderr: "encoded task result exceeds the controller limit", Code: "RESULT_TOO_LARGE",
	})
}

// Report malformed/expired legacy work once without consuming retry budget.
func (c *Client) rejectTask(ctx context.Context, t *task, r result) error {
	short, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	payload, err := resultPayload(t, r)
	if err != nil {
		return err
	}
	err = c.send(short, c.upload, http.MethodPost, "/api/agent/tasks/"+t.TaskID+"/result", payload, nil)
	if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		return nil
	}
	return err
}

func (c *Client) deliverResult(ctx context.Context, t *task, r result) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	payload, err := resultPayload(t, r)
	if err != nil {
		return err
	}
	return c.sendWithReceipt(ctx, "/api/agent/tasks/"+t.TaskID+"/result", payload, resultUploadTimeout, t.DeliveryID != "")
}

func (c *Client) sendWithReceipt(ctx context.Context, path string, payload []byte, attemptTimeout time.Duration, requireReceipt bool) error {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		var receipt taskReceipt
		var response any
		if requireReceipt {
			response = &receipt
		}
		deliveryCtx, cancel := context.WithTimeout(ctx, attemptTimeout)
		err := c.send(deliveryCtx, c.upload, http.MethodPost, path, payload, response)
		cancel()
		if err == nil {
			if !requireReceipt {
				return nil
			}
			if receipt.OK && receipt.Accepted != nil {
				if !*receipt.Accepted {
					return errTaskNotNeeded
				}
				return nil
			}
			err = errors.New("controller did not confirm task delivery")
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempt+1 >= resultUploadRetries || errors.Is(err, ErrUnauthorized) {
			return err
		}
		delay := resultRetryBase << attempt
		var rejected *controllerError
		if errors.As(err, &rejected) {
			if rejected.status < 500 && rejected.status != http.StatusRequestTimeout && rejected.status != http.StatusTooManyRequests {
				return err
			}
			delay = max(delay, rejected.retryAfter)
		}
		if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= delay {
			return err
		}
		if !sleepContext(ctx, delay) {
			return ctx.Err()
		}
	}
}
