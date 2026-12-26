package main

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestSnapshotRestoresRegularOwnerAndMode(t *testing.T) {
	dir := t.TempDir()
	generated := filepath.Join(dir, "generated.conf")
	if err := os.WriteFile(generated, []byte("operator file"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(generated, 0640); err != nil {
		t.Fatal(err)
	}
	// Only the private fixture changes owner. Unprivileged builders still
	// cover the non-socket group and the owner-aware verifier.
	if os.Geteuid() == 0 {
		if err := os.Chown(generated, 65534, 65534); err != nil {
			t.Fatal(err)
		}
	}
	prior, err := capturePath(generated)
	if err != nil || prior.owner == nil || prior.mode != 0640 {
		t.Fatalf("capture metadata: %+v %v", prior, err)
	}
	socketGroup := os.Getegid()
	if prior.owner.gid == socketGroup {
		socketGroup++
	}
	change := birdFileChange{path: generated, before: prior, after: pathState{kind: "missing"}}
	changes := []birdFileChange{change}
	if err := saveBirdRollback(generated, "metadata", changes, socketGroup); err != nil {
		t.Fatal(err)
	}
	verify := func(path string) {
		t.Helper()
		got, err := capturePath(path)
		if err != nil || !reflect.DeepEqual(got, prior) {
			t.Fatalf("metadata mismatch: %+v %v", got, err)
		}
	}
	verify(generated + ".rollback")
	if out := switchBirdFiles(context.Background(), changes, socketGroup, func() commandResult { return commandResult{} }); out.ok {
		t.Fatal("failed apply returned success")
	}
	verify(generated)
	if err := os.Remove(generated); err != nil {
		t.Fatal(err)
	}
	restore, err := prepareBirdRollback(birdBundle{Main: "config"}, generated, dir, "metadata")
	if err != nil {
		t.Fatal(err)
	}
	if out := switchBirdFiles(context.Background(), restore, socketGroup, func() commandResult { return commandResult{ok: true} }); !out.ok {
		t.Fatal(out.stderr)
	}
	verify(generated)
	tampered := prior
	tampered.owner = &birdFileOwner{prior.owner.uid + 1, prior.owner.gid}
	originalDigest, _ := snapshotDigest(generated, generated, prior, 2)
	editedDigest, _ := snapshotDigest(generated, generated, tampered, 2)
	if originalDigest == editedDigest {
		t.Fatal("owner missing from digest")
	}
}

func TestManagedVersionSnapshotChecksTargetBytesAndNeverFollowsOperatorLinks(t *testing.T) {
	for _, resource := range []bool{false, true} {
		dir := t.TempDir()
		generated := filepath.Join(dir, "generated.conf")
		active, prefix := generated, "generated.conf"
		bundle := birdBundle{Main: "replacement"}
		if resource {
			active, prefix = filepath.Join(dir, "resources", "define_test.conf"), "define_test"
			bundle.RemovedResources = []string{"define_test.conf"}
		}
		versions := filepath.Join(filepath.Dir(active), "versions")
		if err := os.MkdirAll(versions, 0700); err != nil {
			t.Fatal(err)
		}
		name := prefix + ".0123456789abcdef.conf"
		version := filepath.Join(versions, name)
		if err := os.WriteFile(version, []byte("original"), 0600); err != nil {
			t.Fatal(err)
		}
		state := pathState{kind: "symlink", target: filepath.Join("versions", name)}
		changes := []birdFileChange{{path: active, before: state}}
		if resource {
			changes = append(changes, birdFileChange{path: generated, before: pathState{kind: "missing"}})
		}
		if err := saveBirdRollback(generated, "check", changes, -1); err != nil {
			t.Fatal(err)
		}
		if _, err := prepareBirdRollback(bundle, generated, dir, "check"); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(version, []byte("modified"), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := prepareBirdRollback(bundle, generated, dir, "check"); err == nil || !strings.Contains(err.Error(), "contents changed") {
			t.Fatalf("edited version was accepted: %v", err)
		}
		if err := os.Remove(version); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("unmanaged", version); err != nil {
			t.Fatal(err)
		}
		if _, err := snapshotDigest(active, generated, state, 2); err == nil {
			t.Fatal("accepted a symlink in versions")
		}
		for _, operator := range []string{"../versions/" + name, "versions/other.0123456789abcdef.conf", "versions/old.conf"} {
			if other, err := managedVersionState(active, generated, operator); err != nil || other != nil {
				t.Fatalf("inspected operator link %s: %v", operator, err)
			}
		}
		// Existing snapshots only bound the link name and must remain usable.
		if digest, err := snapshotDigest(active, generated, state, 0); err != nil || digest != rollbackDigest(state) {
			t.Fatal("legacy digest changed")
		}
	}
}
