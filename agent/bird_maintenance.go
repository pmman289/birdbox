package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const maintenanceOutputLimit = 2 * 1024 * 1024

type birdMaintenance struct {
	run     maintenanceRunner
	page    func(context.Context, string, string, int, int, int, bool) commandResult
	service func(string, string) (string, bool, error)
}

func birdOperationTask(ctx context.Context, method, socket string, params map[string]any, r result) result {
	ops := birdMaintenance{run: runCommand, page: runBirdRoutePage, service: detectBirdService}
	return ops.execute(ctx, method, socket, params, r)
}

func (m birdMaintenance) execute(ctx context.Context, method, socket string, params map[string]any, r result) result {
	mainPath, mainErr := birdParamPath(params, "mainConfigPath", "BIRDBOX_ALLOWED_MAIN_CONFIG")
	generated, genErr := birdParamPath(params, "generatedConfigPath", "BIRDBOX_ALLOWED_GENERATED_CONFIG")
	if mainErr != nil || genErr != nil || checkIncludePaths(mainPath, generated, socket) != nil {
		r.Stderr, r.Code = "invalid or mismatched BIRD instance paths", "INVALID_BIRD_INSTANCE"
		return r
	}
	if method == birdCompareMethod {
		return compareBirdFiles(ctx, params, mainPath, generated, r)
	}
	op, err := parseBirdOperation(method, params)
	loadDisk := op.op == "configure" || op.op == "configure-soft" || op.op == "service-start" || op.op == "service-restart"
	_, hasGuard := params["guard"]
	service := method == birdControlMethod && strings.HasPrefix(op.op, "service-")
	binding, hasBinding := params["binding"]
	fields := 5
	if loadDisk {
		fields++
	}
	if service {
		fields++
	}
	if err != nil || hasGuard != loadDisk || service != hasBinding || len(params) != fields {
		r.Stderr, r.Code = "invalid BIRD operation or parameters", "INVALID_BIRD_OPERATION"
		return r
	}
	if method == birdControlMethod {
		release, err := lockBirdFiles(generated)
		if err != nil {
			return birdLockFailure(r, err)
		}
		defer release()
		rescue := op.op == "service-stop" || op.op == "service-restart"
		if rescue || op.op == "configure" || op.op == "configure-soft" || op.op == "down" || op.op == "graceful-restart" {
			status := m.run(ctx, "birdc", []string{"-s", socket, "-v", "configure status"}, birdReadTimeout, maintenanceOutputLimit)
			if err := validateBirdReadiness(status); err != nil && (!rescue || status.ok) {
				r.Stderr, r.Code = err.Error(), "BIRD_CONFIG_BUSY"
				return r
			}
		}
		if loadDisk && !sameBirdFiles(ctx, params["guard"], mainPath, generated) {
			r.Stderr, r.Code = "设备主配置或受管文件已变化，请重新预检", "BIRD_FILES_CHANGED"
			return r
		}
	}
	var out commandResult
	switch {
	case op.op == "disk-check":
		out = m.run(ctx, "bird", []string{"-p", "-c", mainPath}, birdConfigureTimeout, maintenanceOutputLimit)
	case strings.HasPrefix(op.op, "service-") || op.op == "logs":
		name, systemd, err := m.service(mainPath, socket)
		if err != nil {
			r.Stderr, r.Code = err.Error(), "BIRD_SERVICE_UNBOUND"
			return r
		}
		if service && !matchesServiceBinding(binding, name, systemd) {
			r.Stderr, r.Code = "系统服务绑定已变化，请重新预检", "BIRD_SERVICE_UNBOUND"
			return r
		}
		out = birdServiceCommand(ctx, op, name, systemd, m.run)
	case op.op == "routes" && !op.countOnly:
		out = m.page(ctx, socket, op.text, (op.page-1)*birdPageSize, birdPageSize, maintenanceOutputLimit, true)
	default:
		timeout := birdReadTimeout
		if method == birdControlMethod || op.op == "config-check" {
			timeout = birdConfigureTimeout
		}
		out = m.run(ctx, "birdc", []string{"-s", socket, "-v", op.text}, timeout, maintenanceOutputLimit)
	}
	r.Stdout, r.Stderr, r.OK, r.Code = out.stdout, out.stderr, out.ok, out.code
	return r
}

// The controller may request a comparison, never a file read. Return only
// classifications, optionally with a single aggregate for a pending control.
var digestFormat = regexp.MustCompile(`^[a-f0-9]{64}$`)

func compareBirdFiles(ctx context.Context, params map[string]any, mainPath, generated string, r result) result {
	bind, present := params["bind"]
	if (!present && len(params) != 4) || (present && (bind != true || len(params) != 5)) {
		r.Code, r.Stderr = "INVALID_BIRD_FILES", "invalid managed file list"
		return r
	}
	return observeBirdFiles(ctx, params["expected"], mainPath, generated, present, r)
}

// Called under the deployment lock immediately before loading the files.
func sameBirdFiles(ctx context.Context, input any, mainPath, generated string) bool {
	guard, _ := input.(map[string]any)
	stamp, _ := guard["stamp"].(string)
	if len(guard) != 2 || !digestFormat.MatchString(stamp) {
		return false
	}
	observed := observeBirdFiles(ctx, guard["expected"], mainPath, generated, true, result{})
	return observed.OK && strings.HasSuffix(observed.Stdout, "\n"+stamp)
}

func observeBirdFiles(ctx context.Context, list any, mainPath, generated string, bind bool, r result) result {
	expected, ok := list.([]any)
	invalid := func() result { r.Code, r.Stderr = "INVALID_BIRD_FILES", "invalid managed file list"; return r }
	if !ok || len(expected) == 0 || len(expected) > 4096 {
		return invalid()
	}
	seen := make(map[string]bool)
	statuses := make([]string, 0, len(expected)+2)
	proof := sha256.New()
	for i, raw := range expected {
		if ctx.Err() != nil {
			r.Code, r.Stderr = "TIMEOUT", ctx.Err().Error()
			return r
		}
		item, _ := raw.(map[string]any)
		name, _ := item["name"].(string)
		wanted, _ := item["sha256"].(string)
		if len(item) != 2 || seen[name] || !digestFormat.MatchString(wanted) {
			return invalid()
		}
		seen[name] = true
		path := generated
		if i == 0 {
			if name != "main" {
				return invalid()
			}
		} else {
			if !safeResourceName.MatchString(name) || len(name) > 255 {
				return invalid()
			}
			path = filepath.Join(filepath.Dir(generated), "resources", name)
		}
		data, err := readBirdFile(path, true)
		switch {
		case os.IsNotExist(err):
			statuses = append(statuses, "missing")
		case err != nil:
			if bind {
				r.Code, r.Stderr = "BIRD_FILES_CHANGED", "无法读取受管文件，请核对权限"
				return r
			}
			statuses = append(statuses, "unreadable")
		default:
			sum := sha256.Sum256(data)
			if bind {
				proof.Write(sum[:])
			}
			if hex.EncodeToString(sum[:]) == wanted {
				statuses = append(statuses, "match")
			} else {
				statuses = append(statuses, "different")
			}
		}
	}
	if err := requireIncludeConfig(mainPath, generated); err != nil {
		r.Stderr = err.Error()
		statuses = append(statuses, "invalid")
	} else {
		statuses = append(statuses, "included")
	}
	if bind {
		data, err := readBirdFile(mainPath, true)
		if err != nil {
			r.Code, r.Stderr = "BIRD_FILES_CHANGED", "无法读取 BIRD 主配置，请核对权限"
			return r
		}
		sum := sha256.Sum256(data)
		proof.Write(sum[:])
		proof.Write([]byte(strings.Join(statuses, "\n")))
		statuses = append(statuses, hex.EncodeToString(proof.Sum(nil)))
	}
	r.OK, r.Stdout = true, strings.Join(statuses, "\n")
	return r
}

var serviceNameFormat = regexp.MustCompile(`^bird2?(@[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,62})?$`)

func defaultBirdServicePaths(mainPath, socket string) bool {
	if mainPath != "/etc/bird/bird.conf" && mainPath != "/etc/bird.conf" {
		return false
	}
	switch socket {
	case "/run/bird/bird.ctl", "/var/run/bird/bird.ctl", "/run/bird.ctl", "/var/run/bird.ctl":
		return true
	}
	return false
}

// Multi-instance routing hosts must opt in on the Agent. Neither the unit
// name nor a path to an init script is ever taken from an HTTP/RPC body.
// Compare the reviewed identity with the local selection. The remote
// value never supplies an executable name, a path or a systemctl argument.
func matchesServiceBinding(input any, name string, systemd bool) bool {
	binding, ok := input.(string)
	if !ok || !serviceNameFormat.MatchString(name) {
		return false
	}
	if systemd {
		return binding == "systemd/"+name+".service"
	}
	return !strings.Contains(name, "@") && binding == "procd/"+name
}

func detectBirdService(mainPath, socket string) (string, bool, error) {
	name := os.Getenv("BIRDBOX_BIRD_SERVICE")
	_, err := os.Stat("/run/systemd/system")
	systemd := err == nil
	if name == "" {
		if !defaultBirdServicePaths(mainPath, socket) {
			return "", false, errors.New("自定义实例需在 Agent 上设置 BIRDBOX_BIRD_SERVICE 绑定 BIRD 服务")
		}
		name = "bird"
		if !systemd {
			if _, err := os.Stat("/etc/init.d/bird"); os.IsNotExist(err) {
				name = "bird2"
			}
		}
	}
	if !serviceNameFormat.MatchString(name) || (!systemd && strings.Contains(name, "@")) {
		return "", false, errors.New("Agent 的 BIRD 服务绑定无效")
	}
	if !systemd {
		info, err := os.Stat("/etc/init.d/" + name)
		if err != nil || !info.Mode().IsRegular() || info.Mode()&0111 == 0 {
			return "", false, errors.New("未找到可用的 BIRD 系统服务")
		}
	}
	return name, systemd, nil
}

type maintenanceRunner func(context.Context, string, []string, time.Duration, int64) commandResult

const serviceProperties = "LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus,ActiveEnterTimestamp,Result"

func birdServiceCommand(ctx context.Context, op birdOperation, name string, systemd bool, run maintenanceRunner) commandResult {
	action := strings.TrimPrefix(op.op, "service-")
	switch action {
	case "logs", "status", "start", "restart", "stop", "enable", "disable":
	default:
		return commandResult{code: "INVALID_SERVICE_ACTION", stderr: "unknown service action"}
	}
	if systemd {
		unit := name + ".service"
		switch action {
		case "logs":
			return run(ctx, "journalctl", []string{"--no-pager", "-q", "-u", unit, "-o", "short-iso", "-n", op.lines}, birdReadTimeout, maintenanceOutputLimit)
		case "status":
			r := run(ctx, "systemctl", []string{"--no-pager", "show", "--property=" + serviceProperties, unit}, birdReadTimeout, 64*1024)
			if r.ok {
				r.stdout = "Manager=systemd\nUnit=" + unit + "\n" + r.stdout
			}
			return r
		default:
			return run(ctx, "systemctl", []string{"--no-pager", "--no-ask-password", action, unit}, birdConfigureTimeout, 64*1024)
		}
	}
	script := "/etc/init.d/" + name
	switch action {
	case "logs":
		// OpenWrt logread applies -l to the system log before the expression.
		return run(ctx, "logread", []string{"-l", op.lines, "-e", `^bird2?(\[[0-9]+\])?:`}, birdReadTimeout, maintenanceOutputLimit)
	case "status":
		active, enabled := "active", "enabled"
		for _, q := range []string{"running", "enabled"} {
			r := run(ctx, script, []string{q}, 8*time.Second, 64*1024)
			if !r.ok {
				if r.code != 1 || strings.TrimSpace(r.stderr) != "" {
					return r
				}
				if q == "running" {
					active = "inactive"
				} else {
					enabled = "disabled"
				}
			}
		}
		return commandResult{ok: true, stdout: fmt.Sprintf("Manager=procd\nUnit=%s\nLoadState=loaded\nActiveState=%s\nUnitFileState=%s\n", name, active, enabled)}
	default:
		return run(ctx, script, []string{action}, birdConfigureTimeout, 64*1024)
	}
}

type birdReadiness func(context.Context, string) error

func requireStableBird(parent context.Context, socket string) error {
	return validateBirdReadiness(runBirdcVerbose(parent, socket, "configure status"))
}

func validateBirdReadiness(out commandResult) error {
	if !out.ok {
		return errors.New("无法核实 BIRD 运行配置，请先检查服务和控制通道")
	}
	ready := false
	for _, line := range strings.Split(out.stdout, "\n") {
		if strings.Contains(line, "Configuration unconfirmed") {
			return errors.New("BIRD 正在等待重载确认，请先确认或撤销运行配置")
		}
		if strings.Contains(line, "Daemon is up and running") {
			ready = true
		}
	}
	if !ready {
		return errors.New("BIRD 配置状态未就绪，请等待重载完成后重试")
	}
	return nil
}
