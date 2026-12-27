package main

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestBundleRejectsAmbiguousResources(t *testing.T) {
	file := map[string]any{"relativePath": "define_test.conf", "content": "old"}
	for _, params := range []map[string]any{
		{"config": "config", "resources": []any{file, file}},
		{"config": "config", "resources": []any{file}, "removedResources": []any{"define_test.conf"}},
		{"config": "config", "removedResources": []any{"define_test.conf", "define_test.conf"}},
	} {
		if _, err := parseBirdBundle(params); err == nil {
			t.Fatal("ambiguous resource accepted")
		}
	}
}

func TestBirdTransactionRestoresEveryFileKindAndRejectsStaleRollback(t *testing.T) {
	for _, mode := range []string{"include", "legacy"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			generated := filepath.Join(dir, "generated.conf")
			bundle := birdBundle{
				Main: "new main",
				Resources: []birdResource{
					{RelativePath: "define_new.conf", Content: "new resource"},
					{RelativePath: "define_old.conf", Content: "updated resource"},
				},
				RemovedResources: []string{"define_deleted.conf", "define_link.conf"},
			}
			if err := stageResources(bundle, dir, -1); err != nil {
				t.Fatal(err)
			}
			if _, err := stageMain(bundle, generated, mode, -1); err != nil {
				t.Fatal(err)
			}
			paths := resourceActivePaths(bundle, dir)
			original := map[string]pathState{
				generated: {kind: "file", mode: 0600, data: []byte("old main")},
				paths[0]:  {kind: "missing"},
				paths[1]:  {kind: "file", mode: 0640, data: []byte("old resource")},
				paths[2]:  {kind: "file", mode: 0600, data: []byte("removed resource")},
				paths[3]:  {kind: "symlink", target: "versions/old.conf"},
			}
			for path, state := range original {
				if err := restorePath(path, state, -1); err != nil {
					t.Fatal(err)
				}
				if state.kind == "file" {
					state.owner = &birdFileOwner{os.Geteuid(), os.Getegid()}
					original[path] = state
				}
			}
			checkFiles := func(wantOriginal bool) {
				t.Helper()
				for path, expected := range original {
					state, err := capturePath(path)
					if err != nil || reflect.DeepEqual(state, expected) != wantOriginal {
						t.Fatalf("wrong state for %s after switch: %+v, err=%v", path, state, err)
					}
				}
			}
			changes, err := prepareBirdApply(bundle, mode, generated, dir)
			if err != nil {
				t.Fatal(err)
			}
			if err := saveBirdRollback(generated, "tx1", changes, -1); err != nil {
				t.Fatal(err)
			}
			ok := func() commandResult { return commandResult{ok: true} }
			bad := func() commandResult { return commandResult{stderr: "reload failed"} }
			if out := switchBirdFiles(context.Background(), changes, -1, bad); out.ok || out.stderr != "reload failed" {
				t.Fatalf("expected reload failure, got %+v", out)
			}
			checkFiles(true)
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if out := switchBirdFiles(ctx, changes, -1, ok); out.ok || out.code != "TIMEOUT" {
				t.Fatalf("expected timeout, got %+v", out)
			}
			checkFiles(true)
			if out := switchBirdFiles(context.Background(), changes, -1, ok); !out.ok {
				t.Fatal(out.stderr)
			}
			checkFiles(false)
			if _, err := prepareBirdRollback(bundle, generated, dir, "tx2"); err == nil {
				t.Fatal("accepted unrelated rollback record")
			}
			for path, altered := range map[string]pathState{
				generated: {kind: "file", mode: 0600, data: []byte("unrelated backup")},
				paths[1]:  {kind: "file", mode: 0644, data: original[paths[1]].data},
				paths[3]:  {kind: "symlink", target: "versions/unrelated.conf"},
			} {
				if err := restorePath(path+".rollback", altered, -1); err != nil {
					t.Fatal(err)
				}
				if _, err := prepareBirdRollback(bundle, generated, dir, "tx1"); err == nil {
					t.Fatalf("accepted changed backup for %s", path)
				}
				checkFiles(false)
				if err := restorePath(path+".rollback", original[path], -1); err != nil {
					t.Fatal(err)
				}
			}
			rollback, err := prepareBirdRollback(bundle, generated, dir, "tx1")
			if err != nil {
				t.Fatal(err)
			}
			if out := switchBirdFiles(context.Background(), rollback, -1, bad); out.ok {
				t.Fatal("failed rollback reported success")
			}
			checkFiles(false)
			if out := switchBirdFiles(context.Background(), rollback, -1, ok); !out.ok {
				t.Fatal(out.stderr)
			}
			checkFiles(true)
			if err := os.Remove(paths[1] + ".rollback"); err != nil {
				t.Fatal(err)
			}
			if _, err := prepareBirdRollback(bundle, generated, dir, "tx1"); err == nil {
				t.Fatal("missing backup misinterpreted as newly created resource")
			}
		})
	}
}

func TestBirdApplyUsesOnlyReviewedFiles(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "generated.conf")
	reviewed := birdBundle{Main: "reviewed", Resources: []birdResource{{RelativePath: "define_demo.conf", Content: "first"}}}
	if _, err := stageMain(reviewed, generated, "include", -1); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareBirdApply(reviewed, "include", generated, dir); err == nil {
		t.Fatal("missing resource candidate accepted")
	}
	other := birdBundle{Main: "other", Resources: []birdResource{{RelativePath: "define_demo.conf", Content: "second"}}}
	if err := stageResources(other, dir, -1); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareBirdApply(reviewed, "include", generated, dir); err == nil {
		t.Fatal("candidate from a later preview accepted")
	}
	changes, err := prepareBirdApply(birdBundle{Main: reviewed.Main}, "include", generated, dir)
	if err != nil || len(changes) != 1 || changes[0].path != generated {
		t.Fatalf("explicit empty resource list picked up stale candidates: %+v %v", changes, err)
	}
	if _, err := stageMain(other, generated, "include", -1); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareBirdApply(birdBundle{Main: reviewed.Main}, "include", generated, dir); err == nil {
		t.Fatal("changed main candidate accepted")
	}
	if err := os.WriteFile(generated+".candidate", []byte("external edit"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := prepareBirdApply(other, "include", generated, dir); err == nil {
		t.Fatal("candidate file content no longer matches the reviewed configuration")
	}
}

func TestApplyNotStartedDoesNotConsumePreviousRollback(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "generated.conf")
	previous := generated + ".rollback"
	if err := os.WriteFile(previous, []byte("last good"), 0600); err != nil {
		t.Fatal(err)
	}
	params := map[string]any{
		"deploymentMode": "legacy", "mainConfigPath": filepath.Join(dir, "bird.conf"), "generatedConfigPath": generated,
		"socketPath": filepath.Join(dir, "bird.ctl"), "baseDirectory": dir, "config": "reviewed", "deploymentId": "new",
	}
	got := changeBirdTask(context.Background(), params, result{}, false)
	if got.OK || got.Code != "APPLY_NOT_STARTED" {
		t.Fatalf("unexpected result: %+v", got)
	}
	if data, err := os.ReadFile(previous); err != nil || string(data) != "last good" {
		t.Fatalf("previous backup changed: %v %s", err, data)
	}
}

func TestDeploymentStagesProtectPreinstalledFilesDuringRecovery(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "generated.conf")
	if err := os.WriteFile(generated, []byte("preinstalled"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"", "test"} {
		r := markBirdStaged(generated, id, result{OK: id == ""})
		if r.Result != nil {
			t.Fatalf("preview or failure advertised a rollback marker: %+v", r)
		}
		if _, err := os.Stat(generated + ".rollback.json"); !os.IsNotExist(err) {
			t.Fatalf("unexpected marker: %v", err)
		}
	}
	staged := markBirdStaged(generated, "new", result{OK: true})
	if !staged.OK || !reflect.DeepEqual(staged.Result, map[string]any{"rollbackPrepared": "new"}) {
		t.Fatalf("missing marker acknowledgement: %+v", staged)
	}
	params := map[string]any{
		"deploymentMode": "legacy", "mainConfigPath": filepath.Join(dir, "bird.conf"), "generatedConfigPath": generated,
		"socketPath": filepath.Join(dir, "bird.ctl"), "baseDirectory": dir, "config": "reviewed", "deploymentId": "new",
	}
	// Neither an interrupted backup nor a later preview switches any live paths.
	if err := os.WriteFile(generated+".rollback", []byte("stale"), 0600); err != nil {
		t.Fatal(err)
	}
	markBirdStaged(generated, "", result{OK: true})
	for i := 0; i < 2; i++ {
		got := changeBirdTask(context.Background(), params, result{}, true)
		if !got.OK || got.Code != "APPLY_NOT_STARTED" {
			t.Fatalf("staged-only rollback: %+v", got)
		}
	}
	if data, err := os.ReadFile(generated); err != nil || string(data) != "preinstalled" {
		t.Fatalf("overwrote original file: %v %s", err, data)
	}
	if _, err := prepareBirdRollback(birdBundle{Main: "reviewed"}, generated, dir, "other"); err == nil {
		t.Fatal("accepted a marker from another transaction")
	}
	before, err := capturePath(generated)
	if err != nil {
		t.Fatal(err)
	}
	if err := saveBirdRollback(generated, "new", []birdFileChange{{path: generated, before: before}}, -1); err != nil {
		t.Fatal(err)
	}
	backup, err := prepareBirdRollback(birdBundle{Main: "reviewed"}, generated, dir, "new")
	if err != nil || len(backup) != 1 || string(backup[0].after.data) != "preinstalled" {
		t.Fatalf("snapshot failed to replace staged marker: %v %+v", err, backup)
	}
	failed := markBirdStaged(filepath.Join(generated, "child.conf"), "failure", result{OK: true})
	if failed.OK || failed.Result != nil || failed.Code != "STAGE_FAILED" {
		t.Fatalf("acknowledged an unwritable marker: %+v", failed)
	}
}

func TestIncludeApplyAndRollback(t *testing.T) {
	for _, tc := range []struct {
		name, code                                        string
		removeInclude, failCheck, failReload, failRestore bool
		calls                                             []string
	}{
		{name: "include removed after preflight", removeInclude: true, code: "APPLY_NOT_STARTED"},
		{name: "check rejected", failCheck: true, code: "CHECK_FAILED", calls: []string{"check reviewed"}},
		{name: "reload failed", failReload: true, code: "RELOAD_FAILED", calls: []string{"check reviewed", "configure reviewed", "configure preinstalled"}},
		{name: "reload and recovery failed", failReload: true, failRestore: true, code: "RELOAD_FAILED", calls: []string{"check reviewed", "configure reviewed", "configure preinstalled"}},
		{name: "apply and repeated rollback", calls: []string{"check reviewed", "configure reviewed"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			main := filepath.Join(dir, "bird.conf")
			generated := filepath.Join(dir, "generated.conf")
			socket := filepath.Join(dir, "bird.ctl")
			t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
			t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
			t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
			params := map[string]any{
				"deploymentMode": "include", "mainConfigPath": main, "generatedConfigPath": generated,
				"socketPath": socket, "baseDirectory": dir, "config": "reviewed", "deploymentId": "txn",
			}
			write := func(path, text string) {
				t.Helper()
				if err := os.WriteFile(path, []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
			}
			read := func(path string) string {
				t.Helper()
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				return string(data)
			}
			include := "include \"" + generated + "\";\n"
			// Keep the fixture independent of the host's BIRD group database.
			write(socket, "")
			write(main, "protocol device { }\n"+include)
			write(generated, "preinstalled")
			write(generated+".rollback", "last good")
			if err := requireIncludeConfig(main, generated); err != nil {
				t.Fatal(err)
			}
			if _, err := stageMain(birdBundle{Main: "reviewed"}, generated, "include", -1); err != nil {
				t.Fatal(err)
			}
			if stage := markBirdStaged(generated, "txn", result{OK: true}); !stage.OK {
				t.Fatalf("stage: %+v", stage)
			}
			if tc.removeInclude {
				write(main, "protocol device { }\n# "+include)
			}
			var calls []string
			commands := birdConfigCommands{
				ready: stableFixtureBird,
				check: func(_ context.Context, mode, file, ctl string) commandResult {
					if mode != "include" || file != generated || ctl != socket {
						t.Fatal("unexpected check target")
					}
					calls = append(calls, "check "+read(file))
					if tc.failCheck {
						return commandResult{code: "CHECK_FAILED", stderr: "check rejected"}
					}
					return commandResult{ok: true}
				},
				configure: func(_ context.Context, ctl, command string) commandResult {
					if ctl != socket || command != "configure" {
						t.Fatal("unexpected configure command")
					}
					active := read(generated)
					calls = append(calls, command+" "+active)
					if tc.failRestore || (tc.failReload && active == "reviewed") {
						return commandResult{code: "RELOAD_FAILED", stderr: "reload rejected"}
					}
					return commandResult{ok: true}
				},
			}
			got := commands.change(context.Background(), params, result{}, false)
			if got.OK != (tc.code == "") || (!got.OK && got.Code != tc.code) || !reflect.DeepEqual(calls, tc.calls) {
				t.Fatalf("unexpected result %+v, commands %v", got, calls)
			}
			if strings.Contains(got.Stderr, "restoring running configuration failed") != tc.failRestore {
				t.Fatalf("incorrect recovery report: %+v", got)
			}
			if tc.removeInclude {
				if !strings.Contains(got.Stderr, "缺少活动 Include") || read(generated+".rollback") != "last good" || read(generated) != "preinstalled" {
					t.Fatalf("include check failed to protect live files: %+v", got)
				}
				if undo := commands.change(context.Background(), params, result{}, true); !undo.OK || undo.Code != "APPLY_NOT_STARTED" || len(calls) > 0 {
					t.Fatalf("unexpected rollback after skipped apply: %+v", undo)
				}
				return
			}
			if read(generated+".rollback") != "preinstalled" {
				t.Fatal("missing original backup")
			}
			if got.OK {
				for i := 0; i < 2; i++ {
					calls = nil
					undo := commands.change(context.Background(), params, result{}, true)
					if !undo.OK || !reflect.DeepEqual(calls, []string{"check preinstalled", "configure preinstalled"}) {
						t.Fatalf("rollback %d: %+v, commands %v", i, undo, calls)
					}
				}
			}
			if read(generated) != "preinstalled" {
				t.Fatal("failed to restore preinstalled file")
			}
		})
	}
}

func TestRollbackDigestCompatibility(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "generated.conf")
	resource := filepath.Join(dir, "resources", "define_missing.conf")
	bundle := birdBundle{Main: "reviewed", RemovedResources: []string{"define_missing.conf"}}
	if err := os.WriteFile(generated+".rollback", []byte("previous"), 0600); err != nil {
		t.Fatal(err)
	}
	old := rollbackRecord{DeploymentID: "old", Kinds: map[string]string{generated: "file", resource: "missing"}}
	if err := writeRollbackRecord(generated, old); err != nil {
		t.Fatal(err)
	}
	changes, err := prepareBirdRollback(bundle, generated, dir, "old")
	if err != nil || len(changes) != 2 || string(changes[1].after.data) != "previous" {
		t.Fatalf("legacy record rejected: %v", err)
	}
	old.Digests = map[string]string{generated: rollbackDigest(changes[1].after)}
	if err := writeRollbackRecord(generated, old); err != nil {
		t.Fatal(err)
	}
	if _, err = prepareBirdRollback(bundle, generated, dir, "old"); err == nil {
		t.Fatal("accepted an incomplete set of digests")
	}
}

func TestLegacyAgentCannotClaimAParserOnlyDeployment(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "generated.conf")
	params := map[string]any{
		"deploymentMode": "legacy", "mainConfigPath": filepath.Join(dir, "main.conf"), "generatedConfigPath": generated,
		"socketPath": filepath.Join(dir, "bird.ctl"), "baseDirectory": dir, "config": "reviewed", "deploymentId": "legacy",
	}
	if got := stageBirdTask(context.Background(), params, result{}); got.OK || got.Code != "AGENT_INCLUDE_REQUIRED" {
		t.Fatalf("legacy stage: %+v", got)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("legacy stage left side effects")
	}
	if got := markBirdStaged(generated, "legacy", result{OK: true}); !got.OK {
		t.Fatal(got)
	}
	if got := (birdConfigCommands{}).change(context.Background(), params, result{}, false); got.OK || got.Code != "APPLY_NOT_STARTED" || !strings.Contains(got.Stderr, "Include") {
		t.Fatalf("legacy apply: %+v", got)
	}
}
