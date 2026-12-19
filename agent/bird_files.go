package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

type pathState struct {
	kind   string // missing, symlink, file
	target string
	data   []byte
	mode   os.FileMode
}

func absoluteSafePath(value string) bool {
	if value == "" || strings.IndexByte(value, 0) >= 0 || !filepath.IsAbs(value) {
		return false
	}
	clean := filepath.Clean(value)
	if clean != value {
		return false
	}
	for _, part := range strings.Split(value, string(filepath.Separator)) {
		if part == ".." {
			return false
		}
	}
	return len(value) <= 4096
}

func capturePath(path string) (pathState, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return pathState{kind: "missing"}, nil
		}
		return pathState{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, readErr := os.Readlink(path)
		if readErr != nil {
			return pathState{}, readErr
		}
		return pathState{kind: "symlink", target: target}, nil
	}
	if !info.Mode().IsRegular() {
		return pathState{}, fmt.Errorf("managed path is not a regular file")
	}
	data, readErr := os.ReadFile(path)
	if readErr != nil {
		return pathState{}, readErr
	}
	return pathState{kind: "file", data: data, mode: info.Mode().Perm()}, nil
}

func removePath(path string) error {
	err := os.Remove(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func restorePath(path string, state pathState, gid int) error {
	switch state.kind {
	case "missing":
		return removePath(path)
	case "symlink":
		return replaceSymlink(path, state.target)
	case "file":
		return atomicWrite(path, state.data, state.mode, gid)
	default:
		return fmt.Errorf("unknown path state")
	}
}

func replaceSymlink(path, target string) error {
	if !absoluteSafePath(path) || strings.IndexByte(target, 0) >= 0 || target == "" {
		return fmt.Errorf("invalid symlink")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".birdbox-link-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	_ = tmp.Close()
	_ = os.Remove(tmpPath)
	if err := os.Symlink(target, tmpPath); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return syncDirectory(filepath.Dir(path))
}

func syncDirectory(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func atomicWrite(path string, data []byte, mode os.FileMode, gid int) error {
	if !absoluteSafePath(path) {
		return fmt.Errorf("invalid file path")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".birdbox-file-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err = tmp.Chmod(mode); err == nil {
		_, err = tmp.Write(data)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if gid >= 0 {
		_ = os.Chown(tmpPath, 0, gid)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(path))
}

func socketGID(socket string) int {
	var stat syscall.Stat_t
	if err := syscall.Stat(socket, &stat); err == nil {
		return int(stat.Gid)
	}
	if data, err := os.ReadFile("/etc/group"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			parts := strings.Split(line, ":")
			if len(parts) > 2 && parts[0] == "bird" {
				if gid, err := strconv.Atoi(parts[2]); err == nil && gid > 0 {
					return gid
				}
			}
		}
	}
	return -1
}

func resourceVersion(content string, relative string) (string, error) {
	if !safeResourceName.MatchString(relative) {
		return "", fmt.Errorf("invalid resource name")
	}
	hash := sha256.Sum256([]byte(content))
	return strings.TrimSuffix(relative, ".conf") + "." + hex.EncodeToString(hash[:])[:16] + ".conf", nil
}

func stageResources(bundle birdBundle, base string, gid int) error {
	resourceDir := filepath.Join(base, "resources")
	versionDir := filepath.Join(resourceDir, "versions")
	if err := os.MkdirAll(versionDir, 0750); err != nil {
		return err
	}
	if gid >= 0 {
		_ = os.Chown(resourceDir, 0, gid)
		_ = os.Chown(versionDir, 0, gid)
		_ = os.Chmod(resourceDir, 0750)
		_ = os.Chmod(versionDir, 0750)
	}
	for _, resource := range bundle.Resources {
		versionName, err := resourceVersion(resource.Content, resource.RelativePath)
		if err != nil {
			return err
		}
		versionPath := filepath.Join(versionDir, versionName)
		if err := atomicWrite(versionPath, []byte(resource.Content), 0640, gid); err != nil {
			return err
		}
		active := filepath.Join(resourceDir, resource.RelativePath)
		if err := replaceSymlink(active+".candidate", filepath.Join("versions", versionName)); err != nil {
			return err
		}
	}
	return nil
}

func stageMain(bundle birdBundle, generated, mode string, gid int) (string, error) {
	if mode == "include" {
		base := filepath.Dir(generated)
		versionName := filepath.Base(generated) + "." + hashPrefix(bundle.Main) + ".conf"
		versionPath := filepath.Join(base, "versions", versionName)
		if err := os.MkdirAll(filepath.Dir(versionPath), 0750); err != nil {
			return "", err
		}
		if gid >= 0 {
			_ = os.Chown(filepath.Dir(versionPath), 0, gid)
			_ = os.Chmod(filepath.Dir(versionPath), 0750)
		}
		if err := atomicWrite(versionPath, []byte(bundle.Main), 0640, gid); err != nil {
			return "", err
		}
		candidate := filepath.Join("versions", versionName)
		if err := replaceSymlink(generated+".candidate", candidate); err != nil {
			return "", err
		}
		return candidate, nil
	}
	candidate := generated + ".candidate"
	if err := atomicWrite(candidate, []byte(bundle.Main), 0640, gid); err != nil {
		return "", err
	}
	return candidate, nil
}

func hashPrefix(value string) string {
	hash := sha256.Sum256([]byte(value))
	return hex.EncodeToString(hash[:])[:16]
}

func resourceActivePaths(bundle birdBundle, base string) []string {
	paths := make([]string, 0, len(bundle.Resources)+len(bundle.RemovedResources))
	for _, item := range bundle.Resources {
		paths = append(paths, filepath.Join(base, "resources", item.RelativePath))
	}
	for _, item := range bundle.RemovedResources {
		paths = append(paths, filepath.Join(base, "resources", item))
	}
	return paths
}

func discoverResourceCandidates(base string) []string {
	root := filepath.Join(base, "resources")
	var paths []string
	entries, _ := os.ReadDir(root)
	for _, entry := range entries {
		name, candidate := strings.CutSuffix(entry.Name(), ".candidate")
		if candidate && safeResourceName.MatchString(name) {
			paths = append(paths, filepath.Join(root, name))
		}
	}
	return paths
}

func resolvedTarget(path string) string {
	target, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return ""
	}
	return abs
}

// A versions directory may predate Birdbox or contain an operator's own
// files. Only collect names produced by stageMain and stageResources.
var stagedVersion = regexp.MustCompile(`^(.+)\.[0-9a-f]{16}\.conf(\.tmp)?$`)

func pruneVersions(dir, mainName string, keep map[string]bool) {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return
	}
	resolvedDir := resolvedTarget(dir)
	if resolvedDir == "" {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		match := stagedVersion.FindStringSubmatch(name)
		if match == nil || !entry.Type().IsRegular() {
			continue
		}
		if mainName != "" {
			if match[1] != mainName {
				continue
			}
		} else if !safeResourceName.MatchString(match[1] + ".conf") {
			continue
		}
		if keep[filepath.Join(resolvedDir, name)] {
			continue
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

func gcBirdVersions(generated, base string) {
	mainKeep := map[string]bool{}
	for _, path := range []string{generated, generated + ".candidate", generated + ".rollback"} {
		if target := resolvedTarget(path); target != "" {
			mainKeep[target] = true
		}
	}
	pruneVersions(filepath.Join(filepath.Dir(generated), "versions"), filepath.Base(generated), mainKeep)
	resourceDir := filepath.Join(base, "resources")
	info, err := os.Lstat(resourceDir)
	if err != nil || !info.IsDir() {
		return
	}
	entries, err := os.ReadDir(resourceDir)
	if err != nil {
		return
	}
	resourceKeep := map[string]bool{}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "define_") {
			if target := resolvedTarget(filepath.Join(resourceDir, entry.Name())); target != "" {
				resourceKeep[target] = true
			}
		}
	}
	pruneVersions(filepath.Join(resourceDir, "versions"), "", resourceKeep)
}
