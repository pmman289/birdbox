package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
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
	owner  *birdFileOwner
}

type birdFileOwner struct{ uid, gid int }

func absoluteSafePath(value string) bool {
	if value == "" || strings.ContainsAny(value, "\x00\n\r") || !filepath.IsAbs(value) {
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

// Operator-owned main configs can be symlinks. Version files and journals
// must be regular files themselves. O_NONBLOCK also keeps a FIFO from
// trapping the worker between the metadata check and the open.
func readBirdFile(path string, allowLink bool) ([]byte, error) {
	flags := os.O_RDONLY | syscall.O_NONBLOCK
	if !allowLink {
		flags |= syscall.O_NOFOLLOW
	}
	file, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	state, err := readBirdRegular(file, path)
	return state.data, err
}

// Capture metadata from the descriptor that supplied the bytes. A rename
// between Lstat and Open must never mix two files' ownership and contents.
func readBirdRegular(file *os.File, path string) (pathState, error) {
	info, err := file.Stat()
	if err != nil {
		return pathState{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || info.Size() > maxBirdConfig {
		return pathState{}, fmt.Errorf("invalid or oversized BIRD file: %s", path)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBirdConfig+1))
	if err != nil {
		return pathState{}, err
	}
	if len(data) > maxBirdConfig {
		return pathState{}, fmt.Errorf("BIRD file exceeds size limit: %s", path)
	}
	return pathState{kind: "file", data: data, mode: info.Mode().Perm(),
		owner: &birdFileOwner{int(stat.Uid), int(stat.Gid)}}, nil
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
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return pathState{}, err
	}
	defer file.Close()
	return readBirdRegular(file, path)
}

func removePath(path string) error {
	// Unlink cannot accidentally remove an empty operator directory.
	err := syscall.Unlink(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("unlink %s: %w", path, err)
	}
	return syncDirectory(filepath.Dir(path))
}

func restorePath(path string, state pathState, gid int) error {
	switch state.kind {
	case "missing":
		return removePath(path)
	case "symlink":
		return replaceSymlink(path, state.target)
	case "file":
		if state.owner != nil {
			return atomicWriteOwned(path, state.data, state.mode, *state.owner)
		}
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
	if err := errors.Join(tmp.Close(), os.Remove(tmpPath)); err != nil {
		return err
	}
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
	return atomicWriteOwned(path, data, mode, birdFileOwner{-1, gid})
}

func atomicWriteOwned(path string, data []byte, mode os.FileMode, owner birdFileOwner) error {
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
	if _, err = tmp.Write(data); err == nil && (owner.uid != -1 || owner.gid != -1) {
		err = tmp.Chown(owner.uid, owner.gid)
	}
	if err == nil {
		err = tmp.Chmod(mode)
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
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(path))
}

// The pinned base may itself be a bind mount or alias. The directories
// created below it for versions/resources must not redirect writes or chown.
func ensureBirdDirectory(path string, gid int) error {
	// All callers prepare the parent first. During SSH promotion that parent
	// can belong to the SSH account, which must still be able to deploy if
	// parsing, activation or the controller's final inventory commit fails.
	err := os.Mkdir(path, 0750)
	created := err == nil
	if !created && !os.IsExist(err) {
		return err
	}
	dir, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer dir.Close()
	if gid >= 0 {
		uid := -1 // never take ownership of an existing directory
		if created && os.Geteuid() == 0 {
			var parent syscall.Stat_t
			if err := syscall.Stat(filepath.Dir(path), &parent); err != nil {
				return err
			}
			if int(parent.Gid) == gid {
				uid = int(parent.Uid)
			}
		}
		if err := dir.Chown(uid, gid); err != nil {
			return err
		}
		if err := dir.Chmod(0750); err != nil {
			return err
		}
	}
	return nil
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

// A manual edit through the active symlink can change a version's contents.
// Never overwrite such a file during a preview. The next 16 hex digits
// provide another managed filename with the same cleanup and pinning rules.
func alternateVersion(name, content string) string {
	digest := sha256.Sum256([]byte(content))
	old := "." + hex.EncodeToString(digest[:8]) + ".conf"
	return strings.TrimSuffix(name, old) + "." + hex.EncodeToString(digest[8:16]) + ".conf"
}

func matchesVersion(actual, expected, content string) bool {
	return actual == expected || actual == alternateVersion(expected, content)
}

func writeBirdVersion(directory, name, content string, gid int) (string, error) {
	for _, candidate := range []string{name, alternateVersion(name, content)} {
		path := filepath.Join(directory, candidate)
		state, err := capturePath(path)
		if err != nil {
			return "", err
		}
		switch state.kind {
		case "missing":
			return candidate, atomicWrite(path, []byte(content), 0640, gid)
		case "file":
			if bytes.Equal(state.data, []byte(content)) {
				return candidate, nil
			}
		}
	}
	return "", fmt.Errorf("both managed versions have been modified: %s", name)
}

func stageResources(bundle birdBundle, base string, gid int) error {
	return stageResourcesContext(context.Background(), bundle, base, gid)
}

func stageResourcesContext(ctx context.Context, bundle birdBundle, base string, gid int) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	resourceDir := filepath.Join(base, "resources")
	versionDir := filepath.Join(resourceDir, "versions")
	if err := ensureBirdDirectory(resourceDir, gid); err != nil {
		return err
	}
	if err := ensureBirdDirectory(versionDir, gid); err != nil {
		return err
	}
	for _, resource := range bundle.Resources {
		if err := ctx.Err(); err != nil {
			return err
		}
		versionName, err := resourceVersion(resource.Content, resource.RelativePath)
		if err != nil {
			return err
		}
		versionName, err = writeBirdVersion(versionDir, versionName, resource.Content, gid)
		if err != nil {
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
		if err := ensureBirdDirectory(filepath.Dir(versionPath), gid); err != nil {
			return "", err
		}
		versionName, err := writeBirdVersion(filepath.Dir(versionPath), versionName, bundle.Main, gid)
		if err != nil {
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
