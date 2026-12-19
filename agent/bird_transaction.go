package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Prepare the entire set before changing any active path. A missing resource,
// a regular file and a symlink have different rollback semantics.
type birdFileChange struct {
	path   string
	before pathState
	after  pathState
}

type rollbackRecord struct {
	DeploymentID string            `json:"deploymentId"`
	Staged       bool              `json:"staged,omitempty"`
	Kinds        map[string]string `json:"kinds"`
	Digests      map[string]string `json:"digests,omitempty"`
}

// A matching kind alone cannot detect an overwritten backup. Hash the link
// itself, without reading through an operator-controlled symlink.
func rollbackDigest(state pathState) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%o\x00%s\x00", state.kind, state.mode.Perm(), state.target)
	h.Write(state.data)
	return fmt.Sprintf("%x", h.Sum(nil))
}

// Only a deployment prepares a marker. Previews must leave the previous
// deployment's backup intact, even while the controller is recovering.
func writeRollbackRecord(generated string, record rollbackRecord) error {
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return atomicWrite(generated+".rollback.json", data, 0600, -1)
}

func markBirdStaged(generated, deploymentID string, r result) result {
	if !r.OK || deploymentID == "" {
		return r
	}
	record := rollbackRecord{DeploymentID: deploymentID, Staged: true, Kinds: map[string]string{}}
	if err := writeRollbackRecord(generated, record); err != nil {
		r.OK, r.Code, r.Stderr = false, "STAGE_FAILED", err.Error()
		return r
	}
	r.Result = map[string]any{"rollbackPrepared": deploymentID}
	return r
}

func candidateState(active, expected, expectedLink string) (pathState, error) {
	candidate := active + ".candidate"
	state, err := capturePath(candidate)
	if err != nil {
		return pathState{}, err
	}
	if expectedLink == "" {
		if state.kind != "file" || (expected != "" && !bytes.Equal(state.data, []byte(expected))) {
			return pathState{}, fmt.Errorf("missing or changed candidate for %s", active)
		}
		return state, nil
	}
	if state.kind != "symlink" || state.target != expectedLink {
		return pathState{}, fmt.Errorf("missing or changed candidate link for %s", active)
	}
	version, err := capturePath(filepath.Join(filepath.Dir(active), expectedLink))
	if err != nil || version.kind != "file" || !bytes.Equal(version.data, []byte(expected)) {
		return pathState{}, fmt.Errorf("missing or changed candidate content for %s", active)
	}
	return state, nil
}

func prepareBirdApply(bundle birdBundle, mode, generated, base string) ([]birdFileChange, error) {
	var changes []birdFileChange
	add := func(path string, after pathState) error {
		before, err := capturePath(path)
		if err == nil {
			changes = append(changes, birdFileChange{path: path, before: before, after: after})
		}
		return err
	}
	// Older controllers omitted the whole bundle for session-only changes.
	// A non-empty main with zero resources is an explicit empty resource list.
	if bundle.Main == "" && len(bundle.Resources) == 0 && len(bundle.RemovedResources) == 0 {
		for _, active := range discoverResourceCandidates(base) {
			state, err := capturePath(active + ".candidate")
			if err != nil || state.kind != "symlink" {
				return nil, fmt.Errorf("invalid candidate for %s", active)
			}
			if err = add(active, state); err != nil {
				return nil, err
			}
		}
	}
	for _, resource := range bundle.Resources {
		name, err := resourceVersion(resource.Content, resource.RelativePath)
		if err != nil {
			return nil, err
		}
		active := filepath.Join(base, "resources", resource.RelativePath)
		state, err := candidateState(active, resource.Content, filepath.Join("versions", name))
		if err != nil {
			return nil, err
		}
		if err = add(active, state); err != nil {
			return nil, err
		}
	}
	for _, name := range bundle.RemovedResources {
		if err := add(filepath.Join(base, "resources", name), pathState{kind: "missing"}); err != nil {
			return nil, err
		}
	}
	var main pathState
	var err error
	if mode == "include" && bundle.Main == "" {
		// Compatibility for controllers that only supplied a candidate pointer.
		main, err = capturePath(generated + ".candidate")
		if err == nil && main.kind != "symlink" {
			err = fmt.Errorf("generated config candidate is missing")
		}
	} else {
		link := ""
		if mode == "include" {
			link = filepath.Join("versions", filepath.Base(generated)+"."+hashPrefix(bundle.Main)+".conf")
		}
		main, err = candidateState(generated, bundle.Main, link)
	}
	if err != nil {
		return nil, err
	}
	if err = add(generated, main); err != nil {
		return nil, err
	}
	return changes, nil
}

// Write the marker last. A rollback for a different (or incompletely saved)
// deployment must never consume a previous deployment's rollback files.
func saveBirdRollback(generated, deploymentID string, changes []birdFileChange, gid int) error {
	record := rollbackRecord{
		DeploymentID: deploymentID,
		Kinds:        make(map[string]string, len(changes)),
		Digests:      make(map[string]string, len(changes)),
	}
	for _, change := range changes {
		if err := restorePath(change.path+".rollback", change.before, gid); err != nil {
			return fmt.Errorf("save rollback for %s: %w", change.path, err)
		}
		record.Kinds[change.path] = change.before.kind
		record.Digests[change.path] = rollbackDigest(change.before)
	}
	return writeRollbackRecord(generated, record)
}

func prepareBirdRollback(bundle birdBundle, generated, base, deploymentID string) ([]birdFileChange, error) {
	var record rollbackRecord
	data, err := os.ReadFile(generated + ".rollback.json")
	if err == nil {
		if err = json.Unmarshal(data, &record); err != nil || record.Kinds == nil || record.DeploymentID != deploymentID {
			return nil, fmt.Errorf("rollback record does not match the deployment")
		}
		if record.Staged {
			if deploymentID == "" || len(record.Kinds) != 0 || len(record.Digests) != 0 {
				return nil, fmt.Errorf("invalid staged deployment record")
			}
			// The full backup replaces this record before the first switch.
			return nil, nil
		}
	} else if !os.IsNotExist(err) || deploymentID != "" {
		return nil, fmt.Errorf("read deployment rollback record: %w", err)
	}
	paths := resourceActivePaths(bundle, base)
	if len(paths) == 0 && bundle.Main == "" {
		paths = discoverResourceCandidates(base)
	}
	paths = append(paths, generated)
	if record.Kinds != nil && len(record.Kinds) != len(paths) {
		return nil, fmt.Errorf("rollback resource list does not match the deployment")
	}
	// Accept previous records without digests, but never a partial digest set.
	if record.Digests != nil && len(record.Digests) != len(paths) {
		return nil, fmt.Errorf("incomplete rollback digests")
	}
	changes := make([]birdFileChange, 0, len(paths))
	for _, path := range paths {
		state, err := capturePath(path + ".rollback")
		if err != nil {
			return nil, err
		}
		if record.Kinds != nil && record.Kinds[path] != state.kind {
			return nil, fmt.Errorf("missing or changed rollback for %s", path)
		}
		if record.Digests != nil && record.Digests[path] != rollbackDigest(state) {
			return nil, fmt.Errorf("rollback contents changed for %s", path)
		}
		if record.Kinds == nil && state.kind == "missing" {
			if path == generated {
				return nil, fmt.Errorf("generated config rollback is missing")
			}
			// A legacy snapshot cannot prove that this file was newly added.
			continue
		}
		before, err := capturePath(path)
		if err != nil {
			return nil, err
		}
		changes = append(changes, birdFileChange{path: path, before: before, after: state})
	}
	return changes, nil
}

func switchBirdFiles(ctx context.Context, changes []birdFileChange, gid int, configure func() commandResult) commandResult {
	restore := func(changed []birdFileChange, failure commandResult) commandResult {
		for i := len(changed) - 1; i >= 0; i-- {
			change := changed[i]
			if err := restorePath(change.path, change.before, gid); err != nil {
				failure.stderr += fmt.Sprintf("\nrestore %s: %v", change.path, err)
			}
		}
		return failure
	}
	for i, change := range changes {
		if err := ctx.Err(); err != nil {
			return restore(changes[:i], commandResult{stderr: err.Error(), code: "TIMEOUT"})
		}
		if err := restorePath(change.path, change.after, gid); err != nil {
			// A directory sync error may occur after the rename succeeded.
			return restore(changes[:i+1], commandResult{stderr: err.Error(), code: "SWITCH_FAILED"})
		}
	}
	check := configure()
	if !check.ok {
		return restore(changes, check)
	}
	return check
}

type birdConfigCommands struct {
	check     func(ctx context.Context, mode, generated, socket string) commandResult
	configure func(ctx context.Context, socket, command string) commandResult
}

func changeBirdTask(parent context.Context, params map[string]any, r result, rollback bool) result {
	return (birdConfigCommands{check: runBirdCheck, configure: runBirdcConfigure}).change(parent, params, r, rollback)
}

func (commands birdConfigCommands) change(parent context.Context, params map[string]any, r result, rollback bool) result {
	operation := "APPLY"
	if rollback {
		operation = "ROLLBACK"
	}
	fail := func(err error) result {
		r.Stderr, r.Code = err.Error(), operation+"_FAILED"
		if !rollback {
			// No active file was changed and this attempt owns no backup.
			r.Code = "APPLY_NOT_STARTED"
		}
		return r
	}
	mode, main, generated, socket, base, err := birdPaths(params)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_"+operation
		return r
	}
	bundle, err := parseBirdBundle(params)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_"+operation
		return r
	}
	deploymentID, _ := params["deploymentId"].(string)
	gid := socketGID(socket)
	var changes []birdFileChange
	if rollback {
		changes, err = prepareBirdRollback(bundle, generated, base, deploymentID)
	} else {
		if mode == "include" {
			if err := requireIncludeConfig(main, generated); err != nil {
				return fail(err)
			}
		}
		changes, err = prepareBirdApply(bundle, mode, generated, base)
		if err == nil {
			err = saveBirdRollback(generated, deploymentID, changes, gid)
		}
	}
	if err != nil {
		return fail(err)
	}
	if rollback && len(changes) == 0 {
		r.OK, r.Code = true, "APPLY_NOT_STARTED"
		return r
	}

	reloadAttempted := false
	check := switchBirdFiles(parent, changes, gid, func() commandResult {
		check := commands.check(parent, mode, generated, socket)
		if check.ok && mode == "include" {
			reloadAttempted = true
			configured := commands.configure(parent, socket, "configure")
			check.stdout += configured.stdout
			check.stderr += configured.stderr
			check.ok, check.code = configured.ok, configured.code
		}
		return check
	})
	if !check.ok && reloadAttempted {
		if restored := commands.configure(parent, socket, "configure"); !restored.ok {
			check.stderr = strings.TrimSpace(check.stderr + "\nrestoring running configuration failed: " + restored.stderr)
		}
	}
	if !rollback {
		_ = removePath(generated + ".candidate")
	}
	if check.ok && mode == "include" {
		gcBirdVersions(generated, base)
	}
	r.Stdout, r.Stderr, r.OK, r.Code = check.stdout, check.stderr, check.ok, check.code
	return r
}
