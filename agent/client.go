package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var validTaskID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
var validMethod = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,128}$`)
var ErrUnauthorized = errors.New("agent credentials rejected")
var errRegistrationRequired = errors.New("agent registration required")

type Client struct {
	cfg      Config
	http     *http.Client
	upload   *http.Client
	download *http.Client
}
type registration struct {
	NodeID          string   `json:"nodeId"`
	Token           string   `json:"token"`
	AgentVersion    string   `json:"agentVersion"`
	ProtocolVersion int      `json:"protocolVersion"`
	Capabilities    []string `json:"capabilities"`
	Platform        string   `json:"platform"`
	Architecture    string   `json:"architecture"`
	Hostname        string   `json:"hostname"`
}
type task struct {
	TaskID     string         `json:"taskId"`
	DeliveryID string         `json:"deliveryId,omitempty"`
	NodeID     string         `json:"nodeId"`
	Method     string         `json:"method"`
	Params     map[string]any `json:"params"`
	DeadlineAt string         `json:"deadlineAt"`
}
type pollResponse struct {
	Task *task `json:"task"`
}
type result struct {
	TaskID         string `json:"taskId"`
	DeliveryID     string `json:"deliveryId,omitempty"`
	NodeID         string `json:"nodeId"`
	OK             bool   `json:"ok"`
	Stdout         string `json:"stdout"`
	Stderr         string `json:"stderr"`
	Code           any    `json:"code,omitempty"`
	Result         any    `json:"result,omitempty"`
	restartService string
}

const (
	// Result delivery is latency-sensitive: the controller has its own task
	// deadline. Do not let a single stalled POST consume that entire window.
	resultUploadTimeout = 15 * time.Second
	resultUploadRetries = 3
	resultRetryBase     = 250 * time.Millisecond
)

func NewClient(cfg Config) *Client {
	return NewClientWithTransport(cfg, nil)
}

func NewClientWithTransport(cfg Config, transport http.RoundTripper) *Client {
	rpc := func(timeout time.Duration) *http.Client {
		return &http.Client{Transport: transport, Timeout: timeout, CheckRedirect: controllerRedirect}
	}
	return &Client{cfg: cfg, http: rpc(40 * time.Second), upload: rpc(resultUploadTimeout),
		download: &http.Client{Transport: transport, CheckRedirect: releaseRedirect}}
}

// The registration token and task output are also present in POST bodies.
// Preserve path redirects only when both the origin and method stay intact.
func controllerRedirect(next *http.Request, via []*http.Request) error {
	first := via[0]
	if len(via) >= 10 || next.Method != first.Method || next.URL.Scheme != first.URL.Scheme || !strings.EqualFold(next.URL.Host, first.URL.Host) || next.URL.User != nil {
		return http.ErrUseLastResponse
	}
	return nil
}

const (
	maxControllerResponse = 24 * 1024 * 1024
	maxReceiptResponse    = 64 * 1024
	maxResultStdout       = 6 * 1024 * 1024
	maxResultStderr       = 1 * 1024 * 1024
)

func (c *Client) request(ctx context.Context, method, path string, body any, response any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return c.send(ctx, c.http, method, path, payload, response)
}

type controllerError struct {
	status     int
	retryAfter time.Duration
}

func (e *controllerError) Error() string {
	return fmt.Sprintf("controller returned HTTP %d", e.status)
}

func retryAfter(value string, now time.Time) time.Duration {
	if seconds, err := strconv.ParseUint(value, 10, 31); err == nil {
		return min(time.Duration(seconds)*time.Second, 30*time.Second)
	}
	if when, err := http.ParseTime(value); err == nil && when.After(now) {
		return min(when.Sub(now), 30*time.Second)
	}
	return 0
}

// A request body can be expensive to marshal. Result retries resend one
// bounded representation, always under the original execution deadline.
func (c *Client) send(ctx context.Context, client *http.Client, method, path string, payload []byte, response any) error {
	req, err := http.NewRequestWithContext(ctx, method, c.cfg.ControllerURL+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Cache-Control", "no-store")
	req.Header.Set("Authorization", "Bearer "+c.cfg.Token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		return ErrUnauthorized
	}
	if resp.StatusCode == http.StatusConflict && path == "/api/agent/tasks/poll" {
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxReceiptResponse+1))
		if err != nil {
			return err
		}
		var problem struct {
			Code string `json:"code"`
		}
		if len(data) <= maxReceiptResponse && json.Unmarshal(data, &problem) == nil {
			switch problem.Code {
			case "AGENT_REGISTRATION_REQUIRED", "AGENT_REGISTRATION_REPLACED":
				return errRegistrationRequired
			}
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Proxy error pages may contain request credentials, echoed input or
		// sensitive node details. The status is sufficient for retry decisions.
		return &controllerError{status: resp.StatusCode, retryAfter: retryAfter(resp.Header.Get("Retry-After"), time.Now())}
	}
	limit := maxReceiptResponse
	if path == "/api/agent/tasks/poll" {
		limit = maxControllerResponse
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if err != nil {
		return err
	}
	if len(data) > limit {
		return fmt.Errorf("controller response exceeds %d bytes", limit)
	}
	if response != nil {
		data = bytes.TrimSpace(data)
		if len(data) == 0 || data[0] != '{' || json.Unmarshal(data, response) != nil {
			return errors.New("invalid controller JSON response")
		}
	}
	return nil
}

func (c *Client) Register(ctx context.Context, version string) error {
	var out struct {
		OK      *bool `json:"ok"`
		Version *int  `json:"protocolVersion"`
	}
	capabilities := []string{birdQueryMethod, birdControlMethod, birdCompareMethod, birdRepairMethod, "system.info", "system.interfaces", "network.ip_rules", "network.ip_rules.inspect", ruleTransactionMethod, "bird.inspect", "bird.validate", "bird.stage", "bird.apply", "bird.rollback", "bird.protocol", "bird.routes", "bird.protocol_state", "bird.ospf", "bird.access", "agent.self_upgrade", "task.large_payload", "task.delivery_ack"}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("BIRDBOX_AGENT_LEGACY_EXEC")), "enabled") {
		capabilities = append(capabilities, "legacy.exec")
	}
	err := c.request(ctx, http.MethodPost, "/api/agent/register", registration{
		NodeID: c.cfg.NodeID, Token: c.cfg.Token, AgentVersion: version, ProtocolVersion: 1,
		Capabilities: capabilities,
		Platform:     runtime.GOOS, Architecture: reportedArchitecture(), Hostname: hostname(),
	}, &out)
	if err == nil && ((out.OK != nil && !*out.OK) || (out.Version != nil && *out.Version != 1)) {
		return errors.New("controller refused Agent protocol v1")
	}
	return err
}

func hostname() string { h, _ := os.Hostname(); return h }

func (c *Client) pollTask(ctx context.Context) (*task, error) {
	// A valid idle response explicitly carries task:null. A missing task field
	// leaves this invalid sentinel intact and triggers transport backoff.
	response := pollResponse{Task: &task{}}
	if err := c.request(ctx, http.MethodPost, "/api/agent/tasks/poll", map[string]any{"nodeId": c.cfg.NodeID, "deliveryAck": true}, &response); err != nil {
		return nil, err
	}
	t := response.Task
	if t == nil {
		return nil, nil
	}
	if t.NodeID != c.cfg.NodeID || !validTaskID.MatchString(t.TaskID) || !validMethod.MatchString(t.Method) ||
		t.DeliveryID != "" && !validTaskID.MatchString(t.DeliveryID) {
		return nil, errors.New("controller returned a task with invalid identity or method")
	}
	if t.DeliveryID != "" {
		deadline, err := taskDeadline(t)
		if err != nil {
			return nil, err
		}
		bounded, cancel := context.WithDeadline(ctx, deadline)
		defer cancel()
		if err := c.confirmDelivery(bounded, t); err != nil {
			if errors.Is(err, errTaskNotNeeded) {
				return nil, nil
			}
			return nil, err
		}
	}
	return t, nil
}

func (c *Client) RunPoll(ctx context.Context) error {
	t, err := c.pollTask(ctx)
	if err != nil || t == nil {
		return err
	}
	return c.runTask(ctx, t)
}

func taskDeadline(t *task) (time.Time, error) {
	deadline, err := time.Parse(time.RFC3339Nano, t.DeadlineAt)
	// All v1 controller timeouts are bounded to ten minutes. Allow a minute of
	// clock skew but never let an erroneous date block a writer for hours.
	if err != nil || time.Until(deadline) > 11*time.Minute {
		return time.Time{}, errors.New("controller returned an invalid task deadline")
	}
	return deadline, nil
}

func (c *Client) runTask(ctx context.Context, t *task) error {
	log.Printf("agent task started node_id=%s task_id=%s method=%s", c.cfg.NodeID, t.TaskID, t.Method)
	deadline, deadlineErr := taskDeadline(t)
	if deadlineErr != nil {
		log.Printf("dropping agent task with invalid deadline node_id=%s task_id=%s method=%s", c.cfg.NodeID, t.TaskID, t.Method)
		return c.rejectTask(ctx, t, result{
			TaskID: t.TaskID, NodeID: c.cfg.NodeID, Stderr: "task deadline is invalid", Code: "TASK_INVALID_DEADLINE",
		})
	}
	if !time.Now().Before(deadline) {
		log.Printf("dropping expired agent task node_id=%s task_id=%s method=%s", c.cfg.NodeID, t.TaskID, t.Method)
		return c.rejectTask(ctx, t, result{
			TaskID: t.TaskID, NodeID: c.cfg.NodeID, Stderr: "task deadline expired", Code: "TASK_EXPIRED",
		})
	}
	// The controller removes a task from its pending set at the deadline and
	// may start a rollback. Every operation, including mutating BIRD changes,
	// must stop at that same boundary so a late agent cannot keep changing the
	// node after the controller has moved on.
	bounded, stop := context.WithDeadline(ctx, deadline)
	defer stop()
	taskContext, cancel := context.WithCancelCause(bounded)
	defer cancel(nil)
	heartbeatCtx, stopHeartbeat := context.WithCancel(taskContext)
	heartbeatDone := make(chan struct{})
	go func() {
		defer close(heartbeatDone)
		interval := 15 * time.Second
		if cancellableTask(t.Method) {
			interval = 3 * time.Second
		}
		c.taskHeartbeats(heartbeatCtx, t, cancel, interval)
	}()
	r := c.executeTask(taskContext, *t)
	stopHeartbeat()
	<-heartbeatDone
	if errors.Is(context.Cause(taskContext), errTaskNotNeeded) {
		return nil
	}
	r.Stdout = truncateUTF8(r.Stdout, maxResultStdout)
	r.Stderr = truncateUTF8(r.Stderr, maxResultStderr)
	log.Printf("agent task finished node_id=%s task_id=%s method=%s ok=%t code=%v", c.cfg.NodeID, t.TaskID, t.Method, r.OK, r.Code)
	if err := c.deliverResult(taskContext, t, r); err != nil {
		if r.OK && r.restartService != "" && ctx.Err() == nil && !errors.Is(err, ErrUnauthorized) {
			// The controller may have accepted installation but lost its response.
			// Keep the old process running and publish the actual active version.
			return fmt.Errorf("%w: upgrade receipt unconfirmed", errRegistrationRequired)
		}
		if errors.Is(err, errTaskNotNeeded) {
			return nil
		}
		if ctx.Err() == nil && errors.Is(taskContext.Err(), context.DeadlineExceeded) && !errors.Is(err, ErrUnauthorized) {
			// An expired upload cannot be acknowledged. Poll immediately so a
			// pending rollback need not wait for a fresh registration.
			log.Printf("task deadline reached during delivery node_id=%s task_id=%s", c.cfg.NodeID, t.TaskID)
			return nil
		}
		log.Printf("agent task result delivery failed node_id=%s task_id=%s error=%v", c.cfg.NodeID, t.TaskID, err)
		return err
	}
	if r.OK && r.restartService != "" {
		log.Printf("agent file replacement acknowledged; requesting service restart node_id=%s service=%s", c.cfg.NodeID, r.restartService)
		if err := restartAgentService(ctx, r.restartService, runServiceCommand); err != nil {
			log.Printf("agent service restart failed node_id=%s service=%s error=%v", c.cfg.NodeID, r.restartService, err)
			// Let the controller know the old binary is still in service.
			return fmt.Errorf("%w: service restart failed", errRegistrationRequired)
		}
	}
	return nil
}
