package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// Added fields are optional so a pre-upgrade rollback is still recoverable.
// The fingerprint binds a stage to the complete reviewed file set, including
// removals, which cannot be inferred from candidate symlinks alone.
type rollbackRecord struct {
	DeploymentID string            `json:"deploymentId"`
	Staged       bool              `json:"staged,omitempty"`
	Fingerprint  string            `json:"fingerprint,omitempty"`
	Applied      bool              `json:"applied,omitempty"`
	Restored     bool              `json:"restored,omitempty"`
	Kinds        map[string]string `json:"kinds"`
	Digests      map[string]string `json:"digests,omitempty"`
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

func readRollbackRecord(generated string) (rollbackRecord, error) {
	var record rollbackRecord
	data, err := readBirdFile(generated+".rollback.json", false)
	if err != nil {
		return record, err
	}
	if err := json.Unmarshal(data, &record); err != nil || record.Kinds == nil || record.Applied && record.Restored ||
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

func recordBirdStage(generated, deploymentID, fingerprint string, r result) result {
	if !r.OK || deploymentID == "" {
		return r
	}
	previous, err := readRollbackRecord(generated)
	if os.IsNotExist(err) || err == nil && previous.DeploymentID != deploymentID {
		err = writeRollbackRecord(generated, rollbackRecord{
			DeploymentID: deploymentID, Staged: true, Fingerprint: fingerprint, Kinds: map[string]string{},
		})
	} else if err == nil && (previous.Restored || previous.Fingerprint != "" && previous.Fingerprint != fingerprint) {
		err = fmt.Errorf("deployment has already been rolled back or staged with different content")
	}
	// Repeated staging of a transaction that already switched files must
	// never replace a complete backup with a staged-only marker.
	if err != nil {
		r.OK, r.Code, r.Stderr = false, "STAGE_FAILED", err.Error()
		return r
	}
	r.Result = map[string]any{"rollbackPrepared": deploymentID}
	return r
}

func saveBirdRollback(generated, deploymentID string, changes []birdFileChange, gid int) error {
	_, err := saveBirdSnapshot(context.Background(), generated, deploymentID, "", changes, gid)
	return err
}

// Publish the full marker only after every backup has reached disk.
func saveBirdSnapshot(ctx context.Context, generated, deploymentID, fingerprint string, changes []birdFileChange, gid int) (rollbackRecord, error) {
	record := rollbackRecord{
		DeploymentID: deploymentID, Fingerprint: fingerprint,
		Kinds: make(map[string]string, len(changes)), Digests: make(map[string]string, len(changes)),
	}
	for _, change := range changes {
		if err := ctx.Err(); err != nil {
			return record, err
		}
		if err := restorePath(change.path+".rollback", change.before, gid); err != nil {
			return record, fmt.Errorf("save rollback for %s: %w", change.path, err)
		}
		record.Kinds[change.path] = change.before.kind
		record.Digests[change.path] = rollbackDigest(change.before)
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
