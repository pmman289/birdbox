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
	main, err := paramString(params, "config")
	if err != nil || len(main) > maxBirdConfig || strings.IndexByte(main, 0) >= 0 {
		return birdBundle{}, fmt.Errorf("invalid config")
	}
	bundle := birdBundle{Main: main}
	seen := make(map[string]bool)
	if values, ok := params["resources"].([]any); ok {
		for _, raw := range values {
			item, ok := raw.(map[string]any)
			if !ok {
				return birdBundle{}, fmt.Errorf("invalid resource")
			}
			name, ok := item["relativePath"].(string)
			content, contentOK := item["content"].(string)
			if !ok || !contentOK || !safeResourceName.MatchString(name) || len(content) > maxBirdConfig || strings.IndexByte(content, 0) >= 0 {
				return birdBundle{}, fmt.Errorf("invalid resource")
			}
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
	for _, suffix := range []string{".candidate", ".rollback", ".rollback.json", ""} {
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
	for _, file := range []string{main, generated, socket} {
		switch file {
		case "/", "/etc/birdbox/agent.env", "/etc/birdbox-agent.env", "/usr/local/bin/birdbox-agent", "/usr/local/bin/birdbox-agent.prev",
			"/etc/init.d/birdbox-agent", "/etc/systemd/system/birdbox-agent.service",
			"/etc/birdbox/source-policy-rules.json", "/etc/" + fallbackIPRuleFile:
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
	}
	return
}

func runBirdCheck(parent context.Context, mode, generated, socket string) commandResult {
	if mode == "include" {
		return runBirdcConfigure(parent, socket, "configure check")
	}
	return runCommand(parent, "bird", []string{"-p", "-c", generated}, 120*time.Second, 8*1024*1024)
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
	generatedData, err := os.ReadFile(candidate)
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
	mainData, err := os.ReadFile(mainPath)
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
	if gid >= 0 {
		_ = os.Chown(tempGenerated, 0, gid)
		_ = os.Chown(tempMain, 0, gid)
	}
	return tempMain, tempGenerated, tempDir, nil
}

func runIncludeBirdCheckWith(parent context.Context, executable, mainPath, generated string, bundle birdBundle, base string, gid int) commandResult {
	tempMain, _, tempDir, err := prepareIncludeValidationConfig(mainPath, generated, bundle, base, gid)
	if err != nil {
		return commandResult{stderr: err.Error(), code: "STAGE_FAILED", ok: false}
	}
	defer os.RemoveAll(tempDir)
	return runCommandInDir(parent, executable, []string{"-p", "-c", tempMain}, 120*time.Second, 8*1024*1024, filepath.Dir(mainPath))
}

func stageBirdTask(parent context.Context, params map[string]any, r result) result {
	mode, main, generated, socket, base, err := birdPaths(params)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_STAGE"
		return r
	}
	if mode == "include" {
		if err = requireIncludeConfig(main, generated); err != nil {
			r.Stderr, r.Code = err.Error(), "STAGE_FAILED"
			return r
		}
	}
	bundle, err := parseBirdBundle(params)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_STAGE"
		return r
	}
	gid := socketGID(socket)
	if err = stageResources(bundle, base, gid); err == nil {
		_, err = stageMain(bundle, generated, mode, gid)
	}
	// Keep active/candidate/rollback targets while pruning old previews.
	gcBirdVersions(generated, base)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "STAGE_FAILED"
		return r
	}
	if mode == "legacy" {
		main = ""
	}
	check := runIncludeBirdCheckWith(parent, "bird", main, generated, bundle, base, gid)
	r.Stdout, r.Stderr, r.OK, r.Code = check.stdout, check.stderr, check.ok, check.code
	deploymentID, _ := params["deploymentId"].(string)
	return markBirdStaged(generated, deploymentID, r)
}
