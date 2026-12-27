package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const maxBirdConfig = 16 * 1024 * 1024

var safeResourceName = regexp.MustCompile(`^define_[A-Za-z_][A-Za-z0-9_]*\.conf$`)

type birdResource struct {
	RelativePath string
	Content      string
}

type birdBundle struct {
	Main             string
	Resources        []birdResource
	RemovedResources []string
}

func parseBirdBundle(params map[string]any) (birdBundle, error) {
	if value, present := params["deploymentId"]; present {
		if id, ok := value.(string); !ok || id != "" && !validTaskID.MatchString(id) {
			return birdBundle{}, fmt.Errorf("invalid deploymentId")
		}
	}
	main, err := paramString(params, "config")
	if err != nil || len(main) > maxBirdConfig || strings.IndexByte(main, 0) >= 0 {
		return birdBundle{}, fmt.Errorf("invalid config")
	}
	bundle := birdBundle{Main: main}
	remaining := maxBirdConfig - len(main)
	seen := make(map[string]bool)
	if values, ok := params["resources"].([]any); ok {
		for _, raw := range values {
			item, ok := raw.(map[string]any)
			if !ok {
				return birdBundle{}, fmt.Errorf("invalid resource")
			}
			name, ok := item["relativePath"].(string)
			content, contentOK := item["content"].(string)
			if !ok || !contentOK || !safeResourceName.MatchString(name) || len(content) > remaining || strings.IndexByte(content, 0) >= 0 {
				return birdBundle{}, fmt.Errorf("invalid resource")
			}
			remaining -= len(content)
			if seen[name] {
				return birdBundle{}, fmt.Errorf("resource occurs more than once: %s", name)
			}
			seen[name] = true
			bundle.Resources = append(bundle.Resources, birdResource{RelativePath: name, Content: content})
		}
	} else if params["resources"] != nil {
		return birdBundle{}, fmt.Errorf("resources must be an array")
	}
	if values, ok := params["removedResources"].([]any); ok {
		for _, raw := range values {
			name, ok := raw.(string)
			if !ok || !safeResourceName.MatchString(name) {
				return birdBundle{}, fmt.Errorf("invalid removed resource")
			}
			if seen[name] {
				return birdBundle{}, fmt.Errorf("resource occurs more than once: %s", name)
			}
			seen[name] = true
			bundle.RemovedResources = append(bundle.RemovedResources, name)
		}
	} else if params["removedResources"] != nil {
		return birdBundle{}, fmt.Errorf("removedResources must be an array")
	}
	return bundle, nil
}

func birdParamPath(params map[string]any, name, setting string) (string, error) {
	value, err := paramString(params, name)
	if err != nil || !absoluteSafePath(value) {
		return "", fmt.Errorf("invalid %s", name)
	}
	if allowed := strings.TrimSpace(os.Getenv(setting)); allowed != "" && filepath.Clean(allowed) != value {
		return "", fmt.Errorf("%s is pinned by %s in agent.env", name, setting)
	}
	return value, nil
}

// Only reserve paths written by staging, backup or cleanup. Other files in
// these directories can belong to the operator.
func managedBirdPath(file, generated string) bool {
	if strings.HasPrefix(file, generated+birdLockSuffix+"/") || strings.HasPrefix(file, generated+birdClaimSuffix+"/") {
		return true
	}
	for _, suffix := range []string{".candidate", ".rollback", ".rollback.id", ".rollback.closed", ".rollback.json", birdLockSuffix, birdClaimSuffix, ""} {
		active, ok := strings.CutSuffix(file, suffix)
		if ok && (active == generated || (filepath.Dir(active) == filepath.Join(filepath.Dir(generated), "resources") &&
			safeResourceName.MatchString(filepath.Base(active)))) {
			return true
		}
	}
	match := stagedVersion.FindStringSubmatch(filepath.Base(file))
	if match == nil {
		return false
	}
	switch filepath.Dir(file) {
	case filepath.Join(filepath.Dir(generated), "versions"):
		return match[1] == filepath.Base(generated)
	case filepath.Join(filepath.Dir(generated), "resources", "versions"):
		return safeResourceName.MatchString(match[1] + ".conf")
	}
	return false
}

func checkIncludePaths(main, generated, socket string) error {
	if main == socket || managedBirdPath(main, generated) || managedBirdPath(socket, generated) {
		return fmt.Errorf("main config and socket cannot overlap managed BIRD files")
	}
	return checkReservedPaths(main, generated, socket)
}

func checkReservedPaths(main, generated, socket string) error {
	for _, setting := range []string{"BIRDBOX_IP_RULES_STATE_PATH", "BIRDBOX_CONTROLLER_CA_FILE"} {
		if location := strings.TrimSpace(os.Getenv(setting)); location != "" {
			file := filepath.Clean(location)
			if main == file || socket == file || managedBirdPath(file, generated) {
				return fmt.Errorf("BIRD path overlaps %s", setting)
			}
			if tx := file + ruleTransactionSuffix; setting == "BIRDBOX_IP_RULES_STATE_PATH" && (main == tx || socket == tx || managedBirdPath(tx, generated)) {
				return fmt.Errorf("BIRD path overlaps the policy rule transaction")
			}
		}
	}
	for _, file := range []string{main, generated, socket} {
		switch file {
		case "/", "/etc/birdbox/agent.env", "/etc/birdbox-agent.env", "/usr/local/bin/birdbox-agent", "/usr/local/bin/birdbox-agent.prev",
			"/etc/init.d/birdbox-agent", "/etc/systemd/system/birdbox-agent.service",
			"/etc/birdbox/source-policy-rules.json", "/etc/" + fallbackIPRuleFile,
			"/etc/birdbox/source-policy-rules.json" + ruleTransactionSuffix, "/etc/" + fallbackIPRuleFile + ruleTransactionSuffix:
			return fmt.Errorf("BIRD file cannot use a reserved Agent path")
		}
	}
	return nil
}

func birdPaths(params map[string]any) (mode, mainPath, generatedPath, socketPath, baseDirectory string, err error) {
	mode, err = paramString(params, "deploymentMode")
	if err != nil || (mode != "include" && mode != "legacy") {
		return "", "", "", "", "", fmt.Errorf("invalid deploymentMode")
	}
	mainPath, err = birdParamPath(params, "mainConfigPath", "BIRDBOX_ALLOWED_MAIN_CONFIG")
	if err != nil {
		return "", "", "", "", "", err
	}
	generatedPath, err = birdParamPath(params, "generatedConfigPath", "BIRDBOX_ALLOWED_GENERATED_CONFIG")
	if err != nil {
		return "", "", "", "", "", err
	}
	socketPath, err = birdParamPath(params, "socketPath", "BIRDBOX_ALLOWED_SOCKET")
	if err != nil {
		return "", "", "", "", "", err
	}
	baseDirectory, err = paramString(params, "baseDirectory")
	if err != nil || !absoluteSafePath(baseDirectory) {
		return "", "", "", "", "", fmt.Errorf("invalid baseDirectory")
	}
	if mode == "include" {
		if baseDirectory != filepath.Dir(generatedPath) {
			return "", "", "", "", "", fmt.Errorf("baseDirectory must contain the generated config")
		}
		if err = checkIncludePaths(mainPath, generatedPath, socketPath); err != nil {
			return "", "", "", "", "", err
		}
	} else {
		if managedBirdPath(socketPath, generatedPath) || mainPath == socketPath {
			return "", "", "", "", "", fmt.Errorf("socket cannot overlap managed BIRD files")
		}
		if err = checkReservedPaths(mainPath, generatedPath, socketPath); err != nil {
			return "", "", "", "", "", err
		}
	}
	for _, dir := range []string{filepath.Join(baseDirectory, "resources"), filepath.Join(baseDirectory, "resources", "versions"), filepath.Join(filepath.Dir(generatedPath), "versions")} {
		info, statErr := os.Lstat(dir)
		if os.IsNotExist(statErr) {
			continue
		}
		if statErr != nil || !info.IsDir() {
			return "", "", "", "", "", fmt.Errorf("managed BIRD directory must not be a link or file: %s", dir)
		}
	}
	return
}

const unsupportedLegacyAgent = "整文件 Agent 不能确认运行实例已加载配置，请按节点运维文档迁移到 Include 模式"

func runBirdCheck(parent context.Context, mode, _ string, socket string) commandResult {
	if mode == "include" {
		return runBirdcConfigure(parent, socket, "configure check")
	}
	return commandResult{code: "AGENT_INCLUDE_REQUIRED", stderr: unsupportedLegacyAgent}
}

// prepareIncludeValidationConfig creates an isolated include graph for a
// preflight. The active generated/resource links are deliberately untouched;
// only apply is allowed to switch them and reload the running daemon.
func prepareIncludeValidationConfig(mainPath, generated string, bundle birdBundle, base string, gid int) (string, string, string, error) {
	tempDir, err := os.MkdirTemp("", "birdbox-check-")
	if err != nil {
		return "", "", "", err
	}
	cleanup := func() { _ = os.RemoveAll(tempDir) }
	candidate, err := filepath.EvalSymlinks(generated + ".candidate")
	if err != nil {
		cleanup()
		return "", "", "", err
	}
	generatedData, err := readBirdFile(candidate, false)
	if err != nil {
		cleanup()
		return "", "", "", err
	}
	replacements := make(map[string]string, len(bundle.Resources))
	for _, resource := range bundle.Resources {
		active := filepath.Join(base, "resources", resource.RelativePath)
		candidateResource, resolveErr := filepath.EvalSymlinks(active + ".candidate")
		if resolveErr != nil {
			cleanup()
			return "", "", "", resolveErr
		}
		replacements[active] = candidateResource
	}
	generatedData, matched := rewriteBirdIncludes(generatedData, replacements)
	for active := range replacements {
		if !matched[active] {
			cleanup()
			return "", "", "", fmt.Errorf("候选配置缺少活动 Include：%s", active)
		}
	}
	tempGenerated := filepath.Join(tempDir, "generated.conf")
	if err = os.WriteFile(tempGenerated, generatedData, 0640); err != nil {
		cleanup()
		return "", "", "", err
	}
	if mainPath == "" {
		// Legacy deployments own the whole configuration file.
		return tempGenerated, tempGenerated, tempDir, nil
	}
	mainData, err := readBirdFile(mainPath, true)
	if err != nil {
		cleanup()
		return "", "", "", err
	}
	var replaced bool
	mainData, replaced = replaceActiveBirdInclude(mainData, generated, tempGenerated)
	if !replaced {
		cleanup()
		return "", "", "", fmt.Errorf("BIRD 主配置缺少活动 Include：%s", generated)
	}
	tempMain := filepath.Join(tempDir, "main.conf")
	if err = os.WriteFile(tempMain, mainData, 0640); err != nil {
		cleanup()
		return "", "", "", err
	}
	// The parser runs under the Agent's own identity in this private directory.
	return tempMain, tempGenerated, tempDir, nil
}

type parserRunner func(context.Context, string, []string, time.Duration, int64, string) commandResult

func runIncludeBirdCheckWith(parent context.Context, run parserRunner, mainPath, generated string, bundle birdBundle, base string, gid int) commandResult {
	tempMain, _, tempDir, err := prepareIncludeValidationConfig(mainPath, generated, bundle, base, gid)
	if err != nil {
		return commandResult{stderr: err.Error(), code: "STAGE_FAILED", ok: false}
	}
	defer os.RemoveAll(tempDir)
	return run(parent, "bird", []string{"-p", "-c", tempMain}, 120*time.Second, 8*1024*1024, filepath.Dir(mainPath))
}

func stageBirdTask(parent context.Context, params map[string]any, r result) result {
	return stageBirdTaskWith(parent, params, r, requireStableBird, runCommandInDir)
}

func stageBirdTaskWith(parent context.Context, params map[string]any, r result, ready birdReadiness, parser parserRunner) result {
	mode, main, generated, socket, base, err := birdPaths(params)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_STAGE"
		return r
	}
	if mode != "include" {
		r.Stderr, r.Code = unsupportedLegacyAgent, "AGENT_INCLUDE_REQUIRED"
		return r
	}
	if err = requireIncludeConfig(main, generated); err != nil {
		r.Stderr, r.Code = err.Error(), "STAGE_FAILED"
		return r
	}
	bundle, err := parseBirdBundle(params)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_STAGE"
		return r
	}
	unlock, err := lockBirdFiles(generated)
	if err != nil {
		return birdLockFailure(r, err)
	}
	defer unlock()
	deploymentID, _ := params["deploymentId"].(string)
	fingerprint := bundleFingerprint(bundle)
	if deploymentID != "" {
		if _, err = nextBirdStage(generated, deploymentID, fingerprint); err != nil {
			r.Stderr, r.Code = err.Error(), "STAGE_FAILED"
			return r
		}
	}
	if deploymentID != "" || params["phase"] == "stage" {
		if err = ready(parent, socket); err != nil {
			r.Stderr, r.Code = err.Error(), "BIRD_CONFIG_BUSY"
			return r
		}
	}
	gid := socketGID(socket)
	if err = stageResourcesContext(parent, bundle, base, gid); err == nil {
		err = parent.Err()
	}
	if err == nil {
		_, err = stageMain(bundle, generated, mode, gid)
	}
	// Keep active/candidate/rollback targets while pruning old previews.
	if parent.Err() == nil {
		gcBirdVersions(generated, base)
	}
	if err != nil {
		r.Stderr, r.Code = err.Error(), "STAGE_FAILED"
		return r
	}
	check := runIncludeBirdCheckWith(parent, parser, main, generated, bundle, base, gid)
	r.Stdout, r.Stderr, r.OK, r.Code = check.stdout, check.stderr, check.ok, check.code
	if parent.Err() != nil {
		r.OK, r.Stderr, r.Code = false, parent.Err().Error(), "TIMEOUT"
		return r
	}
	if deploymentID == "" || !r.OK {
		return r
	}
	return recordBirdStage(generated, deploymentID, fingerprint, r)
}
