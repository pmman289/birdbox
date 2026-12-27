package main

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"
)

func readOnlyTask(method string) bool {
	switch method {
	case birdQueryMethod, birdCompareMethod, "system.info", "system.interfaces", "network.ip_rules.inspect", "bird.inspect", "bird.protocol", "bird.routes", "bird.ospf", "bird.access":
		return true
	default:
		return false
	}
}

func truncateUTF8(value string, max int) string {
	if len(value) <= max {
		return value
	}
	const marker = "\n...[birdbox-agent: output truncated]"
	if max <= len(marker) {
		return ""
	}
	cut := max - len(marker)
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut] + marker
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
	if t.Method == ruleTransactionMethod {
		return newIPRuleManager(t.NodeID).task(parent, t.Params, r, true)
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
	if input, ok := t.Params["input"].(string); (!ok && t.Params["input"] != nil) || len(input) > 16*1024*1024 || strings.IndexByte(input, 0) >= 0 {
		r.Stderr = "invalid command input"
		r.Code = "INVALID_INPUT"
		return r
	}
	timeout, timeoutOK := boundedInteger(t.Params, "timeoutMs", 120000, 120000)
	maxBuffer, bufferOK := boundedInteger(t.Params, "maxBuffer", 2*1024*1024, 8*1024*1024)
	if !timeoutOK || timeout < 250 || !bufferOK || maxBuffer < 1024 {
		r.Stderr, r.Code = "invalid command timeout or output limit", "INVALID_COMMAND"
		return r
	}
	if parent.Err() != nil {
		r.Stderr, r.Code = parent.Err().Error(), "TIMEOUT"
		return r
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(timeout)*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	if input, ok := t.Params["input"].(string); ok {
		cmd.Stdin = strings.NewReader(input)
	}
	out := runLimited(ctx, cmd, int64(maxBuffer))
	r.Stdout, r.Stderr, r.OK, r.Code = out.stdout, out.stderr, out.ok, out.code
	return r
}

func boundedInteger(params map[string]any, key string, defaultValue, max int) (int, bool) {
	value, exists := params[key]
	if !exists {
		return defaultValue, true
	}
	var number int
	switch typed := value.(type) {
	case float64:
		number = int(typed)
		if typed != float64(number) {
			return 0, false
		}
	case int:
		number = typed
	default:
		return 0, false
	}
	if number < 0 || number > max {
		return 0, false
	}
	return number, true
}
