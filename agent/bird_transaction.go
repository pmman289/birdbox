package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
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
	if state.kind != "symlink" || !matchesVersion(state.target, expectedLink, expected) {
		return pathState{}, fmt.Errorf("missing or changed candidate link for %s", active)
	}
	version, err := capturePath(filepath.Join(filepath.Dir(active), state.target))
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

func prepareBirdRollback(bundle birdBundle, generated, base, deploymentID string) ([]birdFileChange, error) {
	record, err := readRollbackRecord(generated)
	if err == nil {
		if record.DeploymentID != deploymentID {
			return nil, fmt.Errorf("rollback record does not match the deployment")
		}
		if record.Staged {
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
		if record.Digests != nil {
			digest, err := snapshotDigest(path, generated, state, record.DigestVersion)
			if err != nil {
				return nil, err
			}
			if record.Digests[path] != digest {
				return nil, fmt.Errorf("rollback contents changed for %s", path)
			}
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
	if err := ctx.Err(); err != nil {
		return restore(changes, commandResult{stderr: err.Error(), code: "TIMEOUT"})
	}
	check := configure()
	if err := ctx.Err(); err != nil && check.ok {
		check = commandResult{stderr: err.Error(), code: "TIMEOUT"}
	}
	if !check.ok {
		return restore(changes, check)
	}
	return check
}

type birdConfigCommands struct {
	offline   bool
	ready     birdReadiness
	check     func(ctx context.Context, mode, generated, socket string) commandResult
	configure func(ctx context.Context, socket, command string) commandResult
}

func closeBirdStage(generated string, record rollbackRecord) error {
	record.Staged, record.Restored = false, true
	return writeRollbackRecord(generated, record)
}

func changeBirdTask(parent context.Context, params map[string]any, r result, rollback bool) result {
	return (birdConfigCommands{ready: requireStableBird, check: runBirdCheck, configure: runBirdcConfigure}).change(parent, params, r, rollback)
}

func (commands birdConfigCommands) change(parent context.Context, params map[string]any, r result, rollback bool) result {
	operation := "APPLY"
	if rollback {
		operation = "ROLLBACK"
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
	if err := parent.Err(); err != nil {
		r.Stderr, r.Code = err.Error(), "TIMEOUT"
		return r
	}
	unlock, err := lockBirdFiles(generated)
	if err != nil {
		// Another operation may already be switching files. Never signal
		// APPLY_NOT_STARTED when the outcome cannot yet be observed.
		return birdLockFailure(r, err)
	}
	defer unlock()
	ownsBackup := false
	var untouched *rollbackRecord
	fail := func(err error) result {
		r.Stderr, r.Code = err.Error(), operation+"_FAILED"
		if !rollback && !ownsBackup {
			// The controller forgets a confirmed pre-switch rejection. Close
			// this exact reviewed stage first so delayed copies cannot run.
			if untouched != nil {
				if closeErr := closeBirdStage(generated, *untouched); closeErr != nil {
					r.Stderr += ": could not close staged deployment: " + closeErr.Error()
					return r
				}
			}
			// No active file was changed and this attempt owns no backup.
			r.Code = "APPLY_NOT_STARTED"
		}
		return r
	}
	var record rollbackRecord
	if deploymentID != "" {
		record, err = readRollbackRecord(generated)
		if err != nil {
			if !os.IsNotExist(err) {
				r.Stderr, r.Code = err.Error(), operation+"_FAILED"
				return r
			}
			return fail(err)
		}
		if record.DeploymentID != deploymentID {
			return fail(fmt.Errorf("staged deployment ID does not match request"))
		}
		ownsBackup = !record.Staged && !record.Restored
		if record.Fingerprint != "" && record.Fingerprint != bundleFingerprint(bundle) {
			return fail(fmt.Errorf("reviewed deployment contents changed"))
		}
		if !rollback && record.Restored {
			return fail(fmt.Errorf("cannot apply a rolled-back deployment"))
		}
		if !rollback && record.Staged {
			stage := record
			untouched = &stage
		}
		if rollback && (record.Staged || record.Restored && len(record.Kinds) == 0) {
			if !record.Restored {
				if err := closeBirdStage(generated, record); err != nil {
					return fail(err)
				}
			}
			r.OK, r.Code = true, "APPLY_NOT_STARTED"
			return r
		}
	}
	// A legacy stage that never switched can be closed safely. For a real
	// change the old parser-only path cannot prove a daemon reload.
	if mode != "include" {
		return fail(fmt.Errorf("%s", unsupportedLegacyAgent))
	}
	var changes []birdFileChange
	if rollback {
		if commands.offline {
			if err := commands.ready(parent, socket); err != nil {
				return fail(err)
			}
		}
		changes, err = prepareBirdRollback(bundle, generated, base, deploymentID)
		if err == nil && len(changes) == 0 {
			r.OK, r.Code = true, "APPLY_NOT_STARTED"
			return r
		}
	} else {
		if mode == "include" {
			if err := requireIncludeConfig(main, generated); err != nil {
				return fail(err)
			}
		}
		if ownsBackup {
			if _, err := prepareBirdRollback(bundle, generated, base, deploymentID); err != nil {
				return fail(err)
			}
			if record.Applied && activeBirdBundle(bundle, mode, generated, base) {
				r.OK = true
				return r
			}
		}
		// A normal configure cancels BIRD's undo timer. Recheck under
		// the same file lock as the switch, even after a valid stage.
		if err := commands.ready(parent, socket); err != nil {
			return fail(err)
		}
		changes, err = prepareBirdApply(bundle, mode, generated, base)
	}
	if err != nil {
		return fail(err)
	}
	gid := socketGID(socket)
	if !rollback && !ownsBackup {
		record, err = saveBirdSnapshot(parent, generated, deploymentID, record.Fingerprint, changes, gid, record.Closed...)
		if err != nil {
			return fail(err)
		}
	}
	reloadAttempted := false
	check := switchBirdFiles(parent, changes, gid, func() commandResult {
		check := commands.check(parent, mode, generated, socket)
		if check.ok && mode == "include" && !commands.offline {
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
	if check.ok && deploymentID != "" {
		record.Applied, record.Restored = !rollback, rollback
		if err := writeRollbackRecord(generated, record); err != nil {
			check.ok, check.code, check.stderr = false, operation+"_FAILED", "record completed switch: "+err.Error()
		}
	}
	if !rollback {
		if err := removePath(generated + ".candidate"); err != nil {
			log.Printf("cleanup of generated candidate failed: %v", err)
		}
	}
	if check.ok && mode == "include" && parent.Err() == nil {
		gcBirdVersions(generated, base)
	}
	r.Stdout, r.Stderr, r.OK, r.Code = check.stdout, check.stderr, check.ok, check.code
	return r
}
