package main

// Structured BIRD operations for the outbound agent.  This file intentionally
// uses exec.Command with fixed argument positions; only legacy.exec is allowed
// to execute shell source.

import (
	"context"
	"fmt"
	"net"
	"os"
	"regexp"
	"strings"
	"time"
)

var safeBirdName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var safeInterfaceName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]*$`)
var birdRouteHeader = regexp.MustCompile(`^[[:space:]]*[[:xdigit:].:]+/[0-9]+[[:space:]]`)

func interfaceNames(raw string) string {
	var names []string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		firstColon := strings.IndexByte(line, ':')
		if firstColon < 1 {
			continue
		}
		rest := strings.TrimSpace(line[firstColon+1:])
		secondColon := strings.IndexByte(rest, ':')
		if secondColon < 1 {
			continue
		}
		name := strings.TrimSpace(rest[:secondColon])
		if at := strings.IndexByte(name, '@'); at >= 0 {
			name = name[:at]
		}
		if safeInterfaceName.MatchString(name) {
			names = append(names, name)
		}
	}
	return strings.Join(names, "\n")
}

func paramString(params map[string]any, key string) (string, error) {
	value, ok := params[key].(string)
	if !ok {
		return "", fmt.Errorf("%s must be a string", key)
	}
	return value, nil
}

const (
	// Read-only status queries must never pin a polling worker. Configuration checks and commits retain a larger bounded window.
	birdReadTimeout      = 20 * time.Second
	birdConfigureTimeout = 60 * time.Second
)

func runBirdc(parent context.Context, socket, command string) commandResult {
	return runBirdcTimeout(parent, socket, command, birdReadTimeout)
}

func runBirdcVerbose(parent context.Context, socket, command string) commandResult {
	return runCommand(parent, "birdc", []string{"-s", socket, "-v", command}, birdReadTimeout, 8*1024*1024)
}

func runBirdcTimeout(parent context.Context, socket, command string, timeout time.Duration) commandResult {
	return runCommand(parent, "birdc", []string{"-s", socket, command}, timeout, 8*1024*1024)
}

func runBirdcConfigure(parent context.Context, socket, command string) commandResult {
	return runBirdcTimeout(parent, socket, command, birdConfigureTimeout)
}

func birdTask(parent context.Context, t task, r result) result {
	if t.Method == "bird.validate" {
		return stageBirdTask(parent, t.Params, r)
	}
	return birdTaskStructured(parent, t.Method, t.Params, r)
}

func birdTaskStructured(parent context.Context, method string, params map[string]any, r result) result {
	socket, err := birdParamPath(params, "socketPath", "BIRDBOX_ALLOWED_SOCKET")
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_SOCKET"
		return r
	}
	switch method {
	case "bird.inspect":
		version := runCommand(parent, "bird", []string{"--version"}, 15*time.Second, 64*1024)
		protocols := runBirdcVerbose(parent, socket, "show protocols all")
		r.Stdout = version.stdout + version.stderr + "\n---BIRDBOX---\n" + protocols.stdout
		r.Stderr = strings.TrimSpace(version.stderr + "\n" + protocols.stderr)
		r.OK = version.ok && protocols.ok
		if !version.ok {
			r.Code = version.code
		} else if !protocols.ok {
			r.Code = protocols.code
		}
		if !r.OK && (version.code == "TIMEOUT" || protocols.code == "TIMEOUT") {
			r.Code = "AGENT_TIMEOUT"
		}
		return r
	case "bird.protocol":
		return birdProtocolTaskWith(params, r, func(command string, verbose bool) commandResult {
			if verbose {
				return runBirdcVerbose(parent, socket, command)
			}
			return runBirdc(parent, socket, command)
		})
	case "bird.routes":
		return birdRoutesTask(parent, params, r)
	case "bird.protocol_state":
		name, ok := params["protocolName"].(string)
		enabled, enabledOK := params["enabled"].(bool)
		if !ok || !enabledOK || !safeBirdName.MatchString(name) {
			r.Stderr, r.Code = "invalid protocol state parameters", "INVALID_PROTOCOL"
			return r
		}
		out := runBirdc(parent, socket, map[bool]string{true: "enable ", false: "disable "}[enabled]+name)
		r.Stdout, r.Stderr, r.OK, r.Code = out.stdout, out.stderr, out.ok, out.code
		return r
	case "bird.ospf":
		return birdOspfTask(parent, params, r)
	case "bird.access":
		return birdAccessTask(parent, params, r)
	case "bird.stage":
		return stageBirdTask(parent, params, r)
	case "bird.apply":
		return changeBirdTask(parent, params, r, false)
	case "bird.rollback":
		return changeBirdTask(parent, params, r, true)
	default:
		r.Stderr, r.Code = "unsupported task method: "+method, "METHOD_NOT_ALLOWED"
		return r
	}
}

func birdProtocolTaskWith(params map[string]any, r result, query func(string, bool) commandResult) result {
	protocolName, _ := params["protocolName"].(string)
	ospfState, _ := params["ospfState"].(bool)
	if protocolName != "" && !safeBirdName.MatchString(protocolName) || ospfState && protocolName == "" {
		r.Stderr, r.Code = "invalid protocol name", "INVALID_PROTOCOL"
		return r
	}
	command := "show protocols all"
	if protocolName != "" {
		command += " \"" + protocolName + "\""
	}
	out := query(command, true)
	r.Stdout, r.Stderr, r.OK, r.Code = out.stdout, out.stderr, out.ok, out.code
	// Optional, bounded read-only extension. Older controllers keep the
	// original response; older Agents safely ignore the requested flag.
	if ospfState {
		state := query("show ospf "+protocolName, false)
		r.Stdout += fmt.Sprintf("\n---BIRDBOX-OSPF-STATE---\nstatus=%d\n%s", commandStatus(state), state.stdout+state.stderr)
	}
	return r
}

func birdRouteQuery(params map[string]any) (string, bool) {
	table, tableOK := params["table"].(string)
	protocol, _ := params["protocolName"].(string)
	direction, _ := params["direction"].(string)
	target, _ := params["target"].(string)
	if !tableOK || !safeBirdName.MatchString(table) || protocol != "" && !safeBirdName.MatchString(protocol) {
		return "", false
	}
	if target != "" {
		baseTarget := target
		if index := strings.LastIndex(baseTarget, "%"); index >= 0 {
			baseTarget = baseTarget[:index]
		}
		if net.ParseIP(baseTarget) == nil || strings.ContainsAny(target, " \t\r\n'\"") {
			return "", false
		}
	}
	command := "show route table " + table
	if target != "" {
		command += " for " + target
	}
	if direction == "import" || direction == "export" {
		if protocol == "" {
			return "", false
		}
		if direction == "import" {
			command += " protocol " + protocol
		} else {
			command += " export " + protocol
		}
	}
	command += " all"
	return command, true
}

// Keep route paging bounded at the Agent boundary as well as in the
// controller. This avoids transferring an entire large BIRD table for every
// page request while preserving the same marker consumed by the controller's
// route parser.
func pageBirdRoutes(raw string, offset, limit int) string {
	if offset < 0 || limit < 1 {
		return raw
	}
	lines := strings.Split(raw, "\n")
	selected := make([]string, 0, len(lines))
	if offset > 0 {
		selected = append(selected, "---BIRDBOX-ROUTE-PAGED---")
	}
	routeCount := 0
	selectedRoute := false
	for _, line := range lines {
		if birdRouteHeader.MatchString(line) {
			routeCount++
			if routeCount > offset+limit {
				selected = append(selected, "---BIRDBOX-ROUTE-TRUNCATED---")
				break
			}
			selectedRoute = routeCount > offset
			if selectedRoute {
				selected = append(selected, line)
			}
			continue
		}
		if routeCount == 0 || (selectedRoute && routeCount <= offset+limit) {
			selected = append(selected, line)
		}
	}
	return strings.Join(selected, "\n")
}

func routePageParam(params map[string]any, key string, defaultValue, max int) (int, bool) {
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

func birdRoutesTask(parent context.Context, params map[string]any, r result) result {
	command, valid := birdRouteQuery(params)
	if !valid {
		r.Stderr, r.Code = "invalid route query parameters", "INVALID_ROUTE_QUERY"
		return r
	}
	limit, limitOK := routePageParam(params, "limit", 200, 1000)
	offset, offsetOK := routePageParam(params, "offset", 0, 1_000_000)
	if !limitOK || limit < 1 || !offsetOK {
		r.Stderr, r.Code = "invalid route paging parameters", "INVALID_ROUTE_PAGING"
		return r
	}
	out := runBirdc(parent, params["socketPath"].(string), command)
	r.Stdout, r.Stderr, r.OK, r.Code = pageBirdRoutes(out.stdout, offset, limit), out.stderr, out.ok, out.code
	return r
}

func birdOspfTask(parent context.Context, params map[string]any, r result) result {
	v2, _ := params["v2"].(string)
	v3, _ := params["v3"].(string)
	if !safeBirdName.MatchString(v2) || !safeBirdName.MatchString(v3) {
		r.Stderr, r.Code = "invalid OSPF protocol names", "INVALID_OSPF"
		return r
	}
	socket := params["socketPath"].(string)
	neighbors := runBirdc(parent, socket, "show ospf neighbors")
	v2count := runBirdc(parent, socket, "show route protocol "+v2+" count")
	v3count := runBirdc(parent, socket, "show route protocol "+v3+" count")
	v2routes := runBirdc(parent, socket, "show route table master4 protocol "+v2+" all")
	v3routes := runBirdc(parent, socket, "show route table master6 protocol "+v3+" all")
	interfaces := runCommand(parent, "ip", []string{"-o", "link", "show"}, 15*time.Second, 512*1024)
	r.Stdout = neighbors.stdout + "\n---BIRDBOX-OSPF-V2-COUNT---\n" + v2count.stdout + "\n---BIRDBOX-OSPF-V2-ROUTES---\n" + v2routes.stdout + "\n---BIRDBOX-OSPF-V3-COUNT---\n" + v3count.stdout + "\n---BIRDBOX-OSPF-V3-ROUTES---\n" + v3routes.stdout + "\n---BIRDBOX-OSPF-INTERFACES---\n" + interfaceNames(interfaces.stdout) + "\n---BIRDBOX-OSPF-STATUS---\n" + fmt.Sprintf("neighbors=%d\nv2count=%d\nv2routes=%d\nv3count=%d\nv3routes=%d\ninterfaces=%d\n", commandStatus(neighbors), commandStatus(v2count), commandStatus(v2routes), commandStatus(v3count), commandStatus(v3routes), commandStatus(interfaces))
	r.Stderr = strings.TrimSpace(strings.Join([]string{neighbors.stderr, v2count.stderr, v3count.stderr, v2routes.stderr, v3routes.stderr, interfaces.stderr}, "\n"))
	// Missing OSPF protocols are reported per version. A failed neighbor query
	// means the control socket itself is unavailable and makes the node down.
	r.OK = neighbors.ok && interfaces.ok
	if !neighbors.ok {
		r.Code = neighbors.code
	} else if !interfaces.ok {
		r.Code = interfaces.code
	}
	return r
}

func commandStatus(out commandResult) int {
	if out.ok {
		return 0
	}
	if code, ok := out.code.(int); ok {
		return code
	}
	return 1
}

func birdAccessTask(parent context.Context, params map[string]any, r result) result {
	mainConfig, err := birdParamPath(params, "mainConfigPath", "BIRDBOX_ALLOWED_MAIN_CONFIG")
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_ACCESS"
		return r
	}
	generated, err := birdParamPath(params, "generatedConfigPath", "BIRDBOX_ALLOWED_GENERATED_CONFIG")
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_ACCESS"
		return r
	}
	socket, _ := params["socketPath"].(string)
	if err = checkIncludePaths(mainConfig, generated, socket); err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_ACCESS"
		return r
	}
	for _, item := range []struct{ path, label string }{{mainConfig, "main config"}, {generated, "generated config"}} {
		if _, err := os.Stat(item.path); err != nil {
			r.Stderr, r.Code = item.label+": "+err.Error(), "ACCESS_FAILED"
			return r
		}
	}
	if err := requireIncludeConfig(mainConfig, generated); err != nil {
		r.Stderr, r.Code = err.Error(), "ACCESS_FAILED"
		return r
	}
	out := runBirdc(parent, socket, "show status")
	r.Stdout, r.Stderr, r.OK, r.Code = out.stdout+"\n---BIRDBOX-ACCESS---\n"+os.Getenv("USER"), out.stderr, out.ok, out.code
	return r
}
