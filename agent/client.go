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
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"
)

var validTaskID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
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
	maxResultStdout       = 6 * 1024 * 1024
	maxResultStderr       = 1 * 1024 * 1024
)

func (c *Client) request(ctx context.Context, method, path string, body any, response any) error {
	return c.doRequest(ctx, c.http, method, path, body, response)
}

func (c *Client) doRequest(ctx context.Context, client *http.Client, method, path string, body any, response any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, c.cfg.ControllerURL+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.cfg.Token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxControllerResponse+1))
	if err != nil {
		return err
	}
	if len(data) > maxControllerResponse {
		return fmt.Errorf("controller response exceeds %d bytes", maxControllerResponse)
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return ErrUnauthorized
	}
	if resp.StatusCode == http.StatusConflict && path == "/api/agent/tasks/poll" {
		var problem struct {
			Code string `json:"code"`
		}
		if json.Unmarshal(data, &problem) == nil && problem.Code == "AGENT_REGISTRATION_REQUIRED" {
			return errRegistrationRequired
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Proxy error pages may contain request credentials, echoed input or
		// sensitive node details. The status is sufficient for retry decisions.
		return fmt.Errorf("controller returned HTTP %d", resp.StatusCode)
	}
	if response != nil && len(data) > 0 {
		if err := json.Unmarshal(data, response); err != nil {
			return err
		}
	}
	return nil
}

func (c *Client) Register(ctx context.Context, version string) error {
	var out map[string]any
	capabilities := []string{"system.info", "system.interfaces", "network.ip_rules", "network.ip_rules.inspect", "bird.inspect", "bird.validate", "bird.stage", "bird.apply", "bird.rollback", "bird.protocol", "bird.routes", "bird.protocol_state", "bird.ospf", "bird.access", "agent.self_upgrade", "task.large_payload"}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("BIRDBOX_AGENT_LEGACY_EXEC")), "enabled") {
		capabilities = append(capabilities, "legacy.exec")
	}
	return c.request(ctx, http.MethodPost, "/api/agent/register", registration{
		NodeID: c.cfg.NodeID, Token: c.cfg.Token, AgentVersion: version, ProtocolVersion: 1,
		Capabilities: capabilities,
		Platform:     runtime.GOOS, Architecture: reportedArchitecture(), Hostname: hostname(),
	}, &out)
}

func hostname() string { h, _ := os.Hostname(); return h }

func (c *Client) pollTask(ctx context.Context) (*task, error) {
	var response pollResponse
	if err := c.request(ctx, http.MethodPost, "/api/agent/tasks/poll", map[string]any{"nodeId": c.cfg.NodeID}, &response); err != nil {
		return nil, err
	}
	if response.Task != nil && (response.Task.NodeID != c.cfg.NodeID || !validTaskID.MatchString(response.Task.TaskID)) {
		return nil, errors.New("controller returned a task with invalid identity")
	}
	return response.Task, nil
}

func (c *Client) RunPoll(ctx context.Context) error {
	t, err := c.pollTask(ctx)
	if err != nil || t == nil {
		return err
	}
	return c.runTask(ctx, t)
}

func (c *Client) runTask(ctx context.Context, t *task) error {
	log.Printf("agent task started node_id=%s task_id=%s method=%s", c.cfg.NodeID, t.TaskID, t.Method)
	deadline, deadlineErr := time.Parse(time.RFC3339Nano, t.DeadlineAt)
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
		log.Printf("agent upgrade result delivered; restarting service node_id=%s service=%s", c.cfg.NodeID, r.restartService)
		if err := restartAgentService(ctx, r.restartService, runServiceCommand); err != nil {
			log.Printf("agent service restart failed node_id=%s service=%s error=%v", c.cfg.NodeID, r.restartService, err)
			// Let the controller know the old binary is still in service.
			return fmt.Errorf("%w: service restart failed", errRegistrationRequired)
		}
	}
	return nil
}

// Report malformed/expired work once, without spending the normal retry budget.
func (c *Client) rejectTask(ctx context.Context, t *task, r result) error {
	short, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	err := c.doRequest(short, c.upload, http.MethodPost, "/api/agent/tasks/"+t.TaskID+"/result", r, nil)
	if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		return nil
	}
	return err
}

func (c *Client) deliverResult(ctx context.Context, t *task, r result) error {
	var last error
	for attempt := 0; attempt < resultUploadRetries; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		deliveryCtx, cancel := context.WithTimeout(ctx, resultUploadTimeout)
		err := c.doRequest(deliveryCtx, c.upload, http.MethodPost, "/api/agent/tasks/"+t.TaskID+"/result", r, nil)
		cancel()
		if err == nil {
			return nil
		}
		last = err
		// A rejected credential is terminal; retrying only creates a restart or
		// backoff storm. Do not retry after an explicit unauthorized response.
		if errors.Is(err, ErrUnauthorized) {
			return err
		}
		// The task context ends at the controller deadline. Retrying a delivery
		// that has already reached that deadline cannot make the result atomic
		// with the original operation, so stop before the caller starts rollback.
		if attempt+1 < resultUploadRetries && ctx.Err() == nil {
			delay := resultRetryBase << attempt
			if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= delay {
				return last
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
		} else {
			break
		}
	}
	return last
}

func readOnlyTask(method string) bool {
	switch method {
	case "system.info", "system.interfaces", "network.ip_rules.inspect", "bird.inspect", "bird.protocol", "bird.routes", "bird.ospf", "bird.access":
		return true
	default:
		return false
	}
}

func truncateUTF8(value string, max int) string {
	if len(value) <= max {
		return value
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut] + "\n...[birdbox-agent: output truncated]"
}

func (c *Client) executeTask(parent context.Context, t task) result {
	r := result{TaskID: t.TaskID, NodeID: t.NodeID}
	if t.Method == "system.info" {
		r.OK = true
		r.Result = map[string]any{"os": runtime.GOOS, "arch": runtime.GOARCH, "hostname": hostname(), "agentVersion": version}
		return r
	}
	if t.Method == "system.interfaces" {
		out := runCommand(parent, "ip", []string{"-o", "link", "show"}, 15*time.Second, 512*1024)
		r.Stdout, r.Stderr, r.OK, r.Code = interfaceNames(out.stdout), out.stderr, out.ok, out.code
		return r
	}
	if t.Method == "network.ip_rules" {
		return networkIPRulesTask(parent, t.Params, r)
	}
	if t.Method == "network.ip_rules.inspect" {
		return inspectIPRulesTask(parent, t.Params, r)
	}
	if t.Method == "agent.self_upgrade" {
		return c.upgradeTask(parent, t, r, probeBinary)
	}
	if strings.HasPrefix(t.Method, "bird.") {
		return birdTask(parent, t, r)
	}
	if t.Method != "legacy.exec" {
		r.Stderr = "unsupported task method: " + t.Method
		r.Code = "METHOD_NOT_ALLOWED"
		return r
	}
	command, _ := t.Params["command"].(string)
	if command == "" || len(command) > 256*1024 || strings.IndexByte(command, 0) >= 0 {
		r.Stderr = "invalid command"
		r.Code = "INVALID_COMMAND"
		return r
	}
	if !strings.EqualFold(strings.TrimSpace(os.Getenv("BIRDBOX_AGENT_LEGACY_EXEC")), "enabled") {
		r.Stderr = "legacy.exec disabled on this agent; use structured RPC"
		r.Code = "METHOD_NOT_ALLOWED"
		return r
	}
	if input, ok := t.Params["input"].(string); ok && (len(input) > 16*1024*1024 || strings.IndexByte(input, 0) >= 0) {
		r.Stderr = "invalid command input"
		r.Code = "INVALID_INPUT"
		return r
	}
	timeout := 120 * time.Second
	if n, ok := t.Params["timeoutMs"].(float64); ok && n >= 250 && n <= 120000 {
		timeout = time.Duration(n) * time.Millisecond
	}
	maxBuffer := int64(2 * 1024 * 1024)
	if n, ok := t.Params["maxBuffer"].(float64); ok && n >= 1024 && n <= 8*1024*1024 {
		maxBuffer = int64(n)
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	if input, ok := t.Params["input"].(string); ok {
		cmd.Stdin = strings.NewReader(input)
	}
	out := runLimited(ctx, cmd, maxBuffer)
	r.Stdout, r.Stderr, r.OK, r.Code = out.stdout, out.stderr, out.ok, out.code
	return r
}
