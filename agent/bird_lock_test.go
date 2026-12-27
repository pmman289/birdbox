package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBirdLockExcludesOverlappingChangesAndClosesStagedRollback(t *testing.T) {
	base := t.TempDir()
	generated := filepath.Join(base, "generated.conf")
	main := filepath.Join(base, "main.conf")
	socket := filepath.Join(base, "ctl")
	t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
	t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
	t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
	for file, value := range map[string]string{
		main:      "protocol device { }\ninclude \"" + generated + "\";\n",
		generated: "original", socket: "", generated + ".candidate": "old preview",
	} {
		if err := os.WriteFile(file, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	bundle := birdBundle{Main: "reviewed"}
	params := map[string]any{"deploymentMode": "include", "mainConfigPath": main,
		"generatedConfigPath": generated, "socketPath": socket, "baseDirectory": base,
		"config": bundle.Main, "deploymentId": "cancelled"}
	ctx := context.Background()
	if staged := recordBirdStage(generated, "cancelled", bundleFingerprint(bundle), result{OK: true}); !staged.OK {
		t.Fatal(staged)
	}
	commands := birdConfigCommands{ready: stableFixtureBird}
	run := func(rollback bool) result { return commands.change(ctx, params, result{}, rollback) }
	stage := func() result {
		return stageBirdTaskWith(ctx, params, result{}, stableFixtureBird, func(context.Context, string, []string, time.Duration, int64, string) commandResult {
			t.Fatal("busy or closed deployment ran a parser")
			return commandResult{}
		})
	}

	release, err := lockBirdFiles(generated)
	if err != nil {
		t.Fatal(err)
	}
	for _, got := range []result{run(false), run(true), stage()} {
		if got.OK || got.Code != "BIRD_TRANSACTION_BUSY" {
			t.Fatalf("lost lock contention: %+v", got)
		}
	}
	if unrelated, err := lockBirdFiles(filepath.Join(base, "independent.conf")); err != nil {
		t.Fatal("unrelated active path was locked")
	} else {
		unrelated()
	}
	record, err := readRollbackRecord(generated)
	if err != nil || !record.Staged || record.Restored {
		t.Fatal("competing rollback replaced the active marker")
	}
	release()

	for i := 0; i < 2; i++ {
		if got := run(true); !got.OK || got.Code != "APPLY_NOT_STARTED" {
			t.Fatalf("failed terminal rollback: %+v", got)
		}
	}
	record, err = readRollbackRecord(generated)
	if err != nil || record.Staged || !record.Restored {
		t.Fatal("returned success without a terminal marker")
	}
	if got := run(false); got.OK {
		t.Fatal("late apply accepted")
	}
	if got := stage(); got.OK {
		t.Fatal("late stage accepted")
	}
	if next := recordBirdStage(generated, "later", bundleFingerprint(bundle), result{OK: true}); !next.OK {
		t.Fatal(next)
	}
	if got := stage(); got.OK {
		t.Fatal("superseded stage erased a newer marker")
	}
	if got := run(true); got.OK {
		t.Fatal("different ID accepted")
	}
	for path, expected := range map[string]string{generated: "original", generated + ".candidate": "old preview"} {
		if got, err := os.ReadFile(path); err != nil || string(got) != expected {
			t.Fatalf("changed %s: %q %v", path, got, err)
		}
	}

	// A pre-switch refusal can end a plan without a second rollback RPC.
	// Verify the terminal record is already durable at the first response.
	params["deploymentId"] = "later"
	if got := run(false); got.OK || got.Code != "APPLY_NOT_STARTED" {
		t.Fatalf("unexpected response to invalid candidate: %+v", got)
	}
	if got := stage(); got.OK {
		t.Fatal("pre-switch failure left a stage open")
	}
	if err := os.WriteFile(generated+".rollback.json", []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := run(false); got.OK || got.Code == "APPLY_NOT_STARTED" {
		t.Fatalf("unreadable marker must keep the recovery journal: %+v", got)
	}
}

func TestBirdLockFallbackNeverReclaimsAnotherWritersDirectory(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	path := filepath.Join(t.TempDir(), "generated.conf")
	claim := path + birdClaimSuffix
	if err := os.Mkdir(claim, 0700); err != nil {
		t.Fatal(err)
	}
	if release, err := lockBirdFiles(path); err == nil {
		release()
		t.Fatal("stale or busy claim was stolen")
	}
	if err := os.Remove(claim); err != nil {
		t.Fatal(err)
	}
	release, err := lockBirdFiles(path)
	if err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(claim); err != nil || !info.IsDir() {
		t.Fatal("portable lock missing")
	}
	release()
	if _, err := os.Lstat(claim); !os.IsNotExist(err) {
		t.Fatal("portable claim leaked")
	}
	other := filepath.Join(t.TempDir(), "linked.conf")
	if err := os.Symlink(t.TempDir(), other+birdLockSuffix); err != nil {
		t.Fatal(err)
	}
	if release, err := lockBirdFiles(other); err == nil {
		release()
		t.Fatal("accepted redirected lock")
	}
}

func TestBirdLockRejectsFallbackDuringFlock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "generated.conf")
	// An existing lock inode requires flock even with an empty PATH.
	if err := os.Mkdir(path+birdLockSuffix, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir())
	release, err := lockBirdFiles(path)
	if err != nil {
		t.Fatal(err)
	}
	if other, err := lockBirdFiles(path); err == nil {
		other()
		t.Fatal("PATH change bypassed the active lock")
	}
	release()
	if err := os.Mkdir(path+birdClaimSuffix, 0700); err != nil {
		t.Fatal(err)
	}
	if release, err := lockBirdFiles(path); err == nil {
		release()
		t.Fatal("flock did not protect an existing portable claim")
	}
}
