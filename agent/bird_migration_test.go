package main

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The inventory is still SSH-owned while the replacement Agent stages a
// configuration. Failed validation must leave that account able to deploy.
func TestFailedAgentStageKeepsSshDirectoryOwner(t *testing.T) {
	for _, fixture := range []string{"existing", "new-resources"} {
		t.Run(fixture, func(t *testing.T) {
			base := t.TempDir()
			uid, gid := os.Geteuid(), os.Getegid()
			if uid == 0 {
				uid = 65534
			}
			dirs := []string{base, filepath.Join(base, "versions"), filepath.Join(base, "resources"), filepath.Join(base, "resources", "versions")}
			for i, dir := range dirs {
				if fixture == "new-resources" && i >= 2 {
					continue
				}
				if err := os.MkdirAll(dir, 0750); err != nil {
					t.Fatal(err)
				}
				if err := os.Chown(dir, uid, gid); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(dir, 0750); err != nil {
					t.Fatal(err)
				}
			}
			generated := filepath.Join(base, "generated.conf")
			main, socket := filepath.Join(base, "main.conf"), filepath.Join(base, "ctl")
			for file, content := range map[string]string{
				main:      "protocol device { }\ninclude \"" + generated + "\";\n",
				generated: "SSH active", socket: "",
			} {
				if err := os.WriteFile(file, []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
			t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
			t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
			params := map[string]any{"deploymentMode": "include", "mainConfigPath": main, "generatedConfigPath": generated, "socketPath": socket, "baseDirectory": base, "config": "invalid", "deploymentId": "migration"}
			check := stageBirdTaskWith(context.Background(), params, result{}, stableFixtureBird, func(context.Context, string, []string, time.Duration, int64, string) commandResult {
				return commandResult{ok: false, stderr: "syntax failure"}
			})
			if check.OK || check.Stderr != "syntax failure" {
				t.Fatalf("expected parser failure: %+v", check)
			}
			if data, err := os.ReadFile(generated); err != nil || string(data) != "SSH active" {
				t.Fatalf("active file changed: %s %v", data, err)
			}
			for _, dir := range dirs {
				var info syscall.Stat_t
				if err := syscall.Stat(dir, &info); err != nil {
					t.Fatal(err)
				}
				if int(info.Uid) != uid || int(info.Gid) != gid || info.Mode&0777 != 0750 {
					t.Errorf("%s owner/mode changed to %d:%d %o", dir, info.Uid, info.Gid, info.Mode&0777)
				}
			}
		})
	}
}
