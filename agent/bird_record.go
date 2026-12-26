package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// Added fields are optional so a pre-upgrade rollback is still recoverable.
// The fingerprint binds a stage to the complete reviewed file set, including
// removals, which cannot be inferred from candidate symlinks alone.
type rollbackRecord struct {
	DeploymentID  string            `json:"deploymentId"`
	Staged        bool              `json:"staged,omitempty"`
	Fingerprint   string            `json:"fingerprint,omitempty"`
	Applied       bool              `json:"applied,omitempty"`
	Restored      bool              `json:"restored,omitempty"`
	Kinds         map[string]string `json:"kinds"`
	Digests       map[string]string `json:"digests,omitempty"`
	DigestVersion int               `json:"digestVersion,omitempty"`
	Closed        []string          `json:"closed,omitempty"`
}

func bundleFingerprint(bundle birdBundle) string {
	// All fields are strings or slices of strings and cannot fail to marshal.
	data, _ := json.Marshal(bundle)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

// Hash the link itself without reading through an operator-owned symlink.
func rollbackDigest(state pathState) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%o\x00%s\x00", state.kind, state.mode.Perm(), state.target)
	h.Write(state.data)
	return fmt.Sprintf("%x", h.Sum(nil))
}

// Only generated links into this active file's own versions directory may
// supply bytes to the verifier. Operator-owned symlinks remain opaque. Open
// both the directory and the leaf without following further symbolic links.
func managedVersionState(path, generated, target string) (*pathState, error) {
	name := filepath.Base(target)
	match := stagedVersion.FindStringSubmatch(name)
	prefix := filepath.Base(path)
	if path != generated {
		prefix = strings.TrimSuffix(prefix, ".conf")
	}
	dir := filepath.Join(filepath.Dir(path), "versions")
	if match == nil || match[1] != prefix || match[2] != "" ||
		(target != filepath.Join("versions", name) && target != filepath.Join(dir, name)) {
		return nil, nil
	}
	parent, err := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	fd, err := syscall.Openat(int(parent.Fd()), name, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	state, err := readBirdRegular(file, name)
	return &state, err
}

func snapshotDigest(path, generated string, state pathState, version int) (string, error) {
	if version == 0 {
		return rollbackDigest(state), nil
	}
	hash := sha256.New()
	fmt.Fprint(hash, rollbackDigest(state))
	if state.kind == "symlink" {
		target, err := managedVersionState(path, generated, state.target)
		if err != nil {
			return "", fmt.Errorf("verify managed rollback version for %s: %w", path, err)
		}
		if target != nil {
			fmt.Fprint(hash, rollbackDigest(*target))
			state = *target
		}
	}
	if state.owner != nil {
		fmt.Fprintf(hash, ":%d:%d", state.owner.uid, state.owner.gid)
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}

func readRollbackRecord(generated string) (rollbackRecord, error) {
	var record rollbackRecord
	data, err := readBirdFile(generated+".rollback.json", false)
	if err != nil {
		return record, err
	}
	if err := json.Unmarshal(data, &record); err != nil || record.Kinds == nil || record.Applied && record.Restored ||
		len(record.Closed) > 128 ||
		record.DigestVersion != 0 && (record.DigestVersion != 2 || record.Digests == nil) ||
		record.Staged && (record.DeploymentID == "" || record.Applied || record.Restored || len(record.Kinds) != 0 || len(record.Digests) != 0) {
		return rollbackRecord{}, fmt.Errorf("invalid deployment rollback record")
	}
	return record, nil
}

func writeRollbackRecord(generated string, record rollbackRecord) error {
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	if len(data) > maxBirdConfig {
		return fmt.Errorf("deployment record exceeds size limit")
	}
	return atomicWrite(generated+".rollback.json", data, 0600, -1)
}

func markBirdStaged(generated, deploymentID string, r result) result {
	return recordBirdStage(generated, deploymentID, "", r)
}

// Consult the terminal state both before writing any candidate and when
// publishing the final stage. Existing complete snapshots are never reset.
func nextBirdStage(generated, deploymentID, fingerprint string) (*rollbackRecord, error) {
	previous, err := readRollbackRecord(generated)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	if slices.Contains(previous.Closed, deploymentID) {
		return nil, fmt.Errorf("deployment has been superseded")
	}
	if previous.DeploymentID == deploymentID {
		if previous.Restored || previous.Fingerprint != "" && previous.Fingerprint != fingerprint {
			return nil, fmt.Errorf("deployment has already been rolled back or staged with different content")
		}
		return nil, nil
	}
	closed := previous.Closed
	if previous.DeploymentID != "" {
		if len(closed) == 128 {
			closed = closed[1:]
		}
		closed = append(closed, previous.DeploymentID)
	}
	return &rollbackRecord{DeploymentID: deploymentID, Staged: true, Fingerprint: fingerprint,
		Kinds: map[string]string{}, Closed: closed}, nil
}

func recordBirdStage(generated, deploymentID, fingerprint string, r result) result {
	if !r.OK || deploymentID == "" {
		return r
	}
	if next, err := nextBirdStage(generated, deploymentID, fingerprint); err != nil {
		r.OK, r.Code, r.Stderr = false, "STAGE_FAILED", err.Error()
		return r
	} else if next != nil {
		if err := writeRollbackRecord(generated, *next); err != nil {
			r.OK, r.Code, r.Stderr = false, "STAGE_FAILED", err.Error()
			return r
		}
	}
	r.Result = map[string]any{"rollbackPrepared": deploymentID}
	return r
}

func saveBirdRollback(generated, deploymentID string, changes []birdFileChange, gid int) error {
	_, err := saveBirdSnapshot(context.Background(), generated, deploymentID, "", changes, gid)
	return err
}

// Publish the full marker only after every backup has reached disk.
func saveBirdSnapshot(ctx context.Context, generated, deploymentID, fingerprint string, changes []birdFileChange, gid int, closed ...string) (rollbackRecord, error) {
	record := rollbackRecord{
		DeploymentID: deploymentID, Fingerprint: fingerprint, DigestVersion: 2, Closed: closed,
		Kinds: make(map[string]string, len(changes)), Digests: make(map[string]string, len(changes)),
	}
	for _, change := range changes {
		if err := ctx.Err(); err != nil {
			return record, err
		}
		digest, err := snapshotDigest(change.path, generated, change.before, record.DigestVersion)
		if err != nil {
			return record, err
		}
		if err := restorePath(change.path+".rollback", change.before, gid); err != nil {
			return record, fmt.Errorf("save rollback for %s: %w", change.path, err)
		}
		record.Kinds[change.path] = change.before.kind
		record.Digests[change.path] = digest
	}
	return record, writeRollbackRecord(generated, record)
}

// Only return a duplicate success when the recorded deployment and every
// active byte still match. An intervening manual edit must not be hidden.
func activeBirdBundle(bundle birdBundle, mode, generated, base string) bool {
	if bundle.Main == "" {
		return false
	}
	matches := func(path, content, link string) bool {
		state, err := capturePath(path)
		if err != nil {
			return false
		}
		if link != "" {
			if state.kind != "symlink" || !matchesVersion(state.target, link, content) {
				return false
			}
			state, err = capturePath(filepath.Join(filepath.Dir(path), state.target))
		}
		return err == nil && state.kind == "file" && bytes.Equal(state.data, []byte(content))
	}
	link := ""
	if mode == "include" {
		link = filepath.Join("versions", filepath.Base(generated)+"."+hashPrefix(bundle.Main)+".conf")
	}
	if !matches(generated, bundle.Main, link) {
		return false
	}
	for _, resource := range bundle.Resources {
		name, err := resourceVersion(resource.Content, resource.RelativePath)
		if err != nil || !matches(filepath.Join(base, "resources", resource.RelativePath), resource.Content, filepath.Join("versions", name)) {
			return false
		}
	}
	for _, name := range bundle.RemovedResources {
		if _, err := os.Lstat(filepath.Join(base, "resources", name)); !os.IsNotExist(err) {
			return false
		}
	}
	return true
}
