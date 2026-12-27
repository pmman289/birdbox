package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestRepeatedApplyProtectsFirstBackupAndHonorsRemovalList(t *testing.T) {
	dir := t.TempDir()
	generated, main, socket := filepath.Join(dir, "generated.conf"), filepath.Join(dir, "main.conf"), filepath.Join(dir, "bird.ctl")
	t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
	t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
	t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
	write := func(file, content string) {
		t.Helper()
		if err := os.WriteFile(file, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(file, want string) {
		t.Helper()
		data, err := os.ReadFile(file)
		if err != nil || string(data) != want {
			t.Fatalf("expected %s in %s; got %s, %v", want, file, data, err)
		}
	}
	write(main, "protocol device { }\ninclude \""+generated+"\";\n")
	write(socket, "")
	bundle := birdBundle{Main: "reviewed", RemovedResources: []string{"define_previous.conf"}}
	params := map[string]any{"deploymentMode": "include", "mainConfigPath": main, "generatedConfigPath": generated,
		"socketPath": socket, "baseDirectory": dir, "config": bundle.Main, "removedResources": []any{"define_previous.conf"}, "deploymentId": "new"}
	if err := stageResources(bundle, dir, -1); err != nil {
		t.Fatal(err)
	}
	removed := filepath.Join(dir, "resources", "define_previous.conf")
	write(removed, "preinstalled")
	if _, err := stageMain(bundle, generated, "include", -1); err != nil {
		t.Fatal(err)
	}
	link, err := os.Readlink(generated + ".candidate")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(link, generated); err != nil {
		t.Fatal(err)
	}
	// Simulate a manual edit through the active symlink. Preflight must not
	// modify the live bytes even though the filename hashes the desired bytes.
	write(generated, "operator edit")
	if _, err := stageMain(bundle, generated, "include", -1); err != nil {
		t.Fatal(err)
	}
	expect(generated, "operator edit")
	expect(generated+".candidate", "reviewed")
	stage := func() result { return recordBirdStage(generated, "new", bundleFingerprint(bundle), result{OK: true}) }
	if got := stage(); !got.OK {
		t.Fatalf("stage: %+v", got)
	}
	calls := 0
	commands := birdConfigCommands{ready: stableFixtureBird, check: func(context.Context, string, string, string) commandResult { return commandResult{ok: true} }, configure: func(context.Context, string, string) commandResult { calls++; return commandResult{ok: true} }}
	apply := func(rollback bool) result { return commands.change(context.Background(), params, result{}, rollback) }
	params["removedResources"] = []any{"define_unreviewed.conf"}
	if got := apply(false); got.OK || got.Code != "APPLY_NOT_STARTED" {
		t.Fatalf("accepted unreviewed cleanup: %+v", got)
	}
	params["removedResources"] = []any{"define_previous.conf"}
	params["deploymentId"] = "stale"
	if got := apply(false); got.OK || got.Code != "APPLY_NOT_STARTED" {
		t.Fatalf("accepted stale deployment: %+v", got)
	}
	params["deploymentId"] = "new"
	expect(generated, "operator edit")
	expect(removed, "preinstalled")
	if got := apply(false); !got.OK {
		t.Fatalf("apply: %+v", got)
	}
	expect(generated, "reviewed")
	if _, err := os.Stat(removed); !os.IsNotExist(err) {
		t.Fatalf("stale resource remains: %v", err)
	}
	if got := stage(); !got.OK {
		t.Fatalf("stage retry: %+v", got)
	}
	if got := apply(false); !got.OK || calls != 1 {
		t.Fatalf("duplicate caused reload: %+v calls=%d", got, calls)
	}
	expect(generated+".rollback", "operator edit")
	if got := apply(true); !got.OK {
		t.Fatalf("rollback failed: %+v", got)
	}
	expect(generated, "operator edit")
	expect(removed, "preinstalled")
	if got := apply(false); got.OK || calls != 2 {
		t.Fatalf("late apply after rollback: %+v", got)
	}
	if got := stage(); got.OK {
		t.Fatal("reopened a rolled-back transaction")
	}
}

func TestBirdFilesRefuseRedirectedOrUnboundedInputs(t *testing.T) {
	dir, external := t.TempDir(), t.TempDir()
	linked := filepath.Join(dir, "resources")
	if err := os.Symlink(external, linked); err != nil {
		t.Fatal(err)
	}
	if err := stageResources(birdBundle{}, dir, -1); err == nil {
		t.Fatal("created files through a symlinked resource directory")
	}
	if entries, err := os.ReadDir(external); err != nil || len(entries) != 0 {
		t.Fatalf("changed operator directory: %v %v", entries, err)
	}
	generated := filepath.Join(dir, "generated.conf")
	marker := generated + ".rollback.json"
	if err := os.Symlink(filepath.Join(external, "record.json"), marker); err != nil {
		t.Fatal(err)
	}
	if got := markBirdStaged(generated, "new", result{OK: true}); got.OK {
		t.Fatal("read through a symlinked journal")
	}
	if err := os.WriteFile(generated, []byte{}, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(generated, maxBirdConfig+1); err != nil {
		t.Fatal(err)
	}
	if _, err := capturePath(generated); err == nil {
		t.Fatal("unbounded file accepted")
	}
	if err := removePath(external); err == nil {
		t.Fatal("removed an operator directory")
	}
	t.Setenv("BIRDBOX_IP_RULES_STATE_PATH", marker)
	if err := checkIncludePaths(filepath.Join(dir, "main.conf"), generated, filepath.Join(dir, "ctl")); err == nil {
		t.Fatal("custom state path was not reserved")
	}
}

func TestExpiredSwitchRestoresOriginalFiles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	before := pathState{kind: "file", mode: 0600, data: []byte("original")}
	after := pathState{kind: "file", mode: 0600, data: []byte("candidate")}
	if err := restorePath(path, before, -1); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	got := switchBirdFiles(ctx, []birdFileChange{{path: path, before: before, after: after}}, -1, func() commandResult { cancel(); return commandResult{ok: true} })
	if data, err := os.ReadFile(path); err != nil || string(data) != "original" || got.ok || got.code != "TIMEOUT" {
		t.Fatalf("deadline not honored: %s %v %+v", data, err, got)
	}
}
