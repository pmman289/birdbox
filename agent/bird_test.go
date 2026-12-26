package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestInterfaceNamesPreservesVlanAndPeerNames(t *testing.T) {
	raw := "1: lo: <LOOPBACK>\n2: eth0.100@eth0: <BROADCAST>\n3: veth-peer@if4: <BROADCAST>\n4: br-lan: <BROADCAST>\n"
	if got := interfaceNames(raw); got != "lo\neth0.100\nveth-peer\nbr-lan" {
		t.Fatalf("incorrect interface names: %q", got)
	}
}

func TestRequireActiveDeviceProtocolIgnoresComments(t *testing.T) {
	directory := t.TempDir()
	config := filepath.Join(directory, "bird.conf")
	cases := []struct {
		name  string
		input string
		valid bool
	}{
		{name: "named device", input: "protocol device birdbox_device { }\n", valid: true},
		{name: "unnamed device", input: "protocol device { }\n", valid: true},
		{name: "line comment", input: "# protocol device fake { }\n", valid: false},
		{name: "block comment", input: "/* protocol device fake { } */\n", valid: false},
		{name: "quoted text", input: `define example = "protocol device fake { }";`, valid: false},
	}
	for _, item := range cases {
		t.Run(item.name, func(t *testing.T) {
			if err := os.WriteFile(config, []byte(item.input+"\ninclude \"/etc/bird/generated.conf\";\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			err := requireIncludeConfig(config, "/etc/bird/generated.conf")
			if item.valid && err != nil {
				t.Fatalf("expected active protocol device, got %v", err)
			}
			if !item.valid && (err == nil || !strings.Contains(err.Error(), "缺少活动 protocol device")) {
				t.Fatalf("expected actionable missing-device error, got %v", err)
			}
		})
	}
}

func TestReplaceActiveBirdIncludeIgnoresComments(t *testing.T) {
	target := "/var/lib/birdbox/generated.conf"
	source := []byte("# include \"/var/lib/birdbox/generated.conf\";\n/* include \"/var/lib/birdbox/generated.conf\"; */\ninclude \"/var/lib/birdbox/generated.conf\";\n")
	replaced, ok := replaceActiveBirdInclude(source, target, "/tmp/isolated/generated.conf")
	if !ok {
		t.Fatal("expected an active include")
	}
	result := string(replaced)
	if !strings.Contains(result, "# include \"/var/lib/birdbox/generated.conf\";") || !strings.Contains(result, "/* include \"/var/lib/birdbox/generated.conf\"; */") {
		t.Fatalf("commented examples were unexpectedly changed: %s", result)
	}
	if strings.Count(result, "/tmp/isolated/generated.conf") != 1 {
		t.Fatalf("expected one active include replacement: %s", result)
	}
	if _, ok := replaceActiveBirdInclude([]byte("# include \"/var/lib/birdbox/generated.conf\";\n"), target, "/tmp/isolated/generated.conf"); ok {
		t.Fatal("comment-only include must not be accepted")
	}
}

func TestGcBirdVersionsKeepsOnlyReferencedTargets(t *testing.T) {
	directory := t.TempDir()
	generated := filepath.Join(directory, "generated.conf")
	mainVersions := filepath.Join(directory, "versions")
	resourceDir := filepath.Join(directory, "resources")
	resourceVersions := filepath.Join(resourceDir, "versions")
	if err := os.MkdirAll(resourceVersions, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(mainVersions, 0o750); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{
		"generated.conf.1111111111111111.conf", "generated.conf.2222222222222222.conf", "generated.conf.3333333333333333.conf", "generated.conf.deadbeefdeadbeef.conf",
	} {
		if err := os.WriteFile(filepath.Join(mainVersions, name), []byte(name), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("versions/generated.conf.1111111111111111.conf", generated); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/generated.conf.2222222222222222.conf", generated+".candidate"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/generated.conf.3333333333333333.conf", generated+".rollback"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"define_demo.1111111111111111.conf", "define_demo.2222222222222222.conf", "define_demo.deadbeefdeadbeef.conf"} {
		if err := os.WriteFile(filepath.Join(resourceVersions, name), []byte(name), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	activeResource := filepath.Join(resourceDir, "define_demo.conf")
	if err := os.Symlink("versions/define_demo.1111111111111111.conf", activeResource); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/define_demo.2222222222222222.conf", activeResource+".candidate"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/define_demo.1111111111111111.conf", activeResource+".rollback"); err != nil {
		t.Fatal(err)
	}

	unmanaged := []string{
		filepath.Join(mainVersions, "generated.conf.manual.conf"),
		filepath.Join(mainVersions, "generated.conf.archive.abcdef1234567890.conf"),
		filepath.Join(mainVersions, "generated.conf.111111111111111x.conf"),
		filepath.Join(resourceVersions, "define_demo.operator.conf"),
		filepath.Join(resourceVersions, "define_other.temp.1111111111111111.conf"),
	}
	for _, file := range unmanaged {
		if err := os.WriteFile(file, []byte("preserve"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	gcBirdVersions(generated, directory)
	for _, file := range unmanaged {
		if data, err := os.ReadFile(file); err != nil || string(data) != "preserve" {
			t.Fatalf("unmanaged file affected by garbage collection: %s: %v", file, err)
		}
	}
	for _, name := range []string{"generated.conf.1111111111111111.conf", "generated.conf.2222222222222222.conf", "generated.conf.3333333333333333.conf"} {
		if _, err := os.Stat(filepath.Join(mainVersions, name)); err != nil {
			t.Fatalf("referenced main version removed: %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(mainVersions, "generated.conf.deadbeefdeadbeef.conf")); !os.IsNotExist(err) {
		t.Fatalf("stale main version remains: %v", err)
	}
	for _, name := range []string{"define_demo.1111111111111111.conf", "define_demo.2222222222222222.conf"} {
		if _, err := os.Stat(filepath.Join(resourceVersions, name)); err != nil {
			t.Fatalf("referenced resource version removed: %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(resourceVersions, "define_demo.deadbeefdeadbeef.conf")); !os.IsNotExist(err) {
		t.Fatalf("stale resource version remains: %v", err)
	}
}

func TestRepeatedStageKeepsVersionDirectoriesBounded(t *testing.T) {
	directory := t.TempDir()
	generated := filepath.Join(directory, "generated.conf")
	resource := birdResource{RelativePath: "define_demo.conf", Content: "define DEMO = [ 192.0.2.0/24 ];\n"}
	if err := os.MkdirAll(filepath.Join(directory, "resources", "versions"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(directory, "versions"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "versions", "generated.initial.conf"), []byte("protocol device { }\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/generated.initial.conf", generated); err != nil {
		t.Fatal(err)
	}
	for index := 0; index < 50; index++ {
		bundle := birdBundle{Main: "protocol device { }\n# stage " + strconv.Itoa(index) + "\n", Resources: []birdResource{{RelativePath: resource.RelativePath, Content: resource.Content + strconv.Itoa(index)}}}
		if err := stageResources(bundle, directory, -1); err != nil {
			t.Fatal(err)
		}
		if _, err := stageMain(bundle, generated, "include", -1); err != nil {
			t.Fatal(err)
		}
		gcBirdVersions(generated, directory)
	}
	countRegular := func(dir, prefix string) int {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasPrefix(entry.Name(), prefix) {
				count++
			}
		}
		return count
	}
	if countRegular(filepath.Join(directory, "versions"), "generated.") > 3 {
		t.Fatalf("main version GC left too many files")
	}
	if countRegular(filepath.Join(directory, "resources", "versions"), "define_") > 3 {
		t.Fatalf("resource version GC left too many files")
	}
}

func TestCapturePathAcceptsRegularFileAndSymlink(t *testing.T) {
	directory := t.TempDir()
	generated := filepath.Join(directory, "generated.conf")
	data := []byte("external change\n")
	if err := os.WriteFile(generated, data, 0o600); err != nil {
		t.Fatal(err)
	}
	state, err := capturePath(generated)
	if err != nil || state.kind != "file" || string(state.data) != string(data) {
		t.Fatalf("expected regular file snapshot, got %#v, %v", state, err)
	}
	if err := os.Symlink("versions/current.conf", generated+".link"); err != nil {
		t.Fatal(err)
	}
	state, err = capturePath(generated + ".link")
	if err != nil || state.kind != "symlink" || state.target != "versions/current.conf" {
		t.Fatalf("expected symlink snapshot, got %#v, %v", state, err)
	}
}

func TestRestorePathRestoresExternalRegularFile(t *testing.T) {
	directory := t.TempDir()
	generated := filepath.Join(directory, "generated.conf")
	if err := os.WriteFile(generated, []byte("controller version\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	state, err := capturePath(generated)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(generated, []byte("external edit\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := restorePath(generated, state, -1); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(generated)
	if err != nil {
		t.Fatal(err)
	}
	if string(content) != "controller version\n" {
		t.Fatalf("restored content = %q", content)
	}
	info, err := os.Stat(generated)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o640 {
		t.Fatalf("restored mode = %o, want 640", info.Mode().Perm())
	}
}

func TestRestorePathReplacesExternalFileWithControllerSymlink(t *testing.T) {
	directory := t.TempDir()
	generated := filepath.Join(directory, "generated.conf")
	if err := os.WriteFile(generated, []byte("external edit\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	state := pathState{kind: "symlink", target: "versions/controller.conf"}
	if err := restorePath(generated, state, -1); err != nil {
		t.Fatal(err)
	}
	target, err := os.Readlink(generated)
	if err != nil {
		t.Fatal(err)
	}
	if target != state.target {
		t.Fatalf("restored target = %q, want %q", target, state.target)
	}
}

func TestCapturePathRejectsNonRegularFiles(t *testing.T) {
	directory := t.TempDir()
	pipe := filepath.Join(directory, "generated.conf")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := capturePath(pipe); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("expected non-regular file error, got %v", err)
	}
}

func TestPrepareIncludeValidationConfigKeepsActiveLinksUntouched(t *testing.T) {
	directory := t.TempDir()
	configDir := filepath.Join(directory, "birdbox")
	versionsDir := filepath.Join(configDir, "versions")
	resourceDir := filepath.Join(configDir, "resources")
	resourceVersions := filepath.Join(resourceDir, "versions")
	if err := os.MkdirAll(resourceVersions, 0o750); err != nil {
		t.Fatal(err)
	}
	generated := filepath.Join(configDir, "generated.conf")
	currentMain := filepath.Join(versionsDir, "generated.current.conf")
	candidateMain := filepath.Join(versionsDir, "generated.candidate.conf")
	if err := os.MkdirAll(versionsDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(currentMain, []byte("protocol device { }\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	resourceCurrent := filepath.Join(resourceVersions, "define.current.conf")
	resourceCandidate := filepath.Join(resourceVersions, "define.candidate.conf")
	if err := os.WriteFile(resourceCurrent, []byte("define TEST = [ 192.0.2.0/24 ];\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(resourceCandidate, []byte("define TEST = [ 198.51.100.0/24 ];\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(candidateMain, []byte("include \""+filepath.Join(resourceDir, "define_test.conf")+"\";\nprotocol device { }\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/generated.current.conf", generated); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/generated.candidate.conf", generated+".candidate"); err != nil {
		t.Fatal(err)
	}
	activeResource := filepath.Join(resourceDir, "define_test.conf")
	if err := os.Symlink("versions/define.current.conf", activeResource); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("versions/define.candidate.conf", activeResource+".candidate"); err != nil {
		t.Fatal(err)
	}
	mainPath := filepath.Join(directory, "bird.conf")
	if err := os.WriteFile(mainPath, []byte("include \""+generated+"\";\nprotocol device { }\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	bundle := birdBundle{Main: "ignored", Resources: []birdResource{{RelativePath: "define_test.conf", Content: "define TEST = [ 198.51.100.0/24 ];\n"}}}
	tempMain, tempGenerated, tempDir, err := prepareIncludeValidationConfig(mainPath, generated, bundle, configDir, -1)
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(tempDir)
	activeTarget, err := os.Readlink(generated)
	if err != nil {
		t.Fatal(err)
	}
	if activeTarget != "versions/generated.current.conf" {
		t.Fatalf("active generated target changed during preflight: %q", activeTarget)
	}
	activeTarget, err = os.Readlink(activeResource)
	if err != nil {
		t.Fatal(err)
	}
	if activeTarget != "versions/define.current.conf" {
		t.Fatalf("active resource target changed during preflight: %q", activeTarget)
	}
	mainData, err := os.ReadFile(tempMain)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(mainData), tempGenerated) {
		t.Fatalf("temporary main config did not point to temporary generated config: %s", mainData)
	}
	generatedData, err := os.ReadFile(tempGenerated)
	if err != nil {
		t.Fatal(err)
	}
	resolvedCandidate, err := filepath.EvalSymlinks(activeResource + ".candidate")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(generatedData), resolvedCandidate) {
		t.Fatalf("temporary generated config did not point to candidate resource: %s", generatedData)
	}

	t.Run("parser command and cleanup", func(t *testing.T) {
		var parserInput []byte
		var candidate string
		checkParser := func(ctx context.Context, program string, args []string, timeout time.Duration, max int64, cwd string) commandResult {
			if program != "bird" || len(args) != 3 || args[0] != "-p" || args[1] != "-c" || cwd != filepath.Dir(mainPath) {
				t.Fatalf("unexpected preflight command %q %q, directory %q", program, args, cwd)
			}
			if ctx.Err() != nil || timeout != 120*time.Second || max != 8*1024*1024 {
				t.Fatalf("unexpected execution bounds: %v, %v, %v", ctx.Err(), timeout, max)
			}
			candidate = args[2]
			input, err := os.ReadFile(candidate)
			if err != nil {
				t.Fatal(err)
			}
			parserInput = input
			return commandResult{ok: true}
		}
		check := runIncludeBirdCheckWith(context.Background(), checkParser, mainPath, generated, bundle, configDir, -1)
		if !check.ok {
			t.Fatalf("isolated BIRD preflight failed: %#v", check)
		}
		if _, err := os.Stat(filepath.Dir(candidate)); !os.IsNotExist(err) {
			t.Fatalf("temporary parser directory not cleaned up: %v", err)
		}
		if !strings.Contains(string(parserInput), "/birdbox-check-") || strings.Contains(string(parserInput), generated) {
			t.Fatalf("parser did not receive the isolated main config: %s", parserInput)
		}
		activeTarget, err = os.Readlink(generated)
		if err != nil {
			t.Fatal(err)
		}
		if activeTarget != "versions/generated.current.conf" {
			t.Fatalf("active generated target changed while executing preflight: %q", activeTarget)
		}
		activeTarget, err = os.Readlink(activeResource)
		if err != nil {
			t.Fatal(err)
		}
		if activeTarget != "versions/define.current.conf" {
			t.Fatalf("active resource target changed while executing preflight: %q", activeTarget)
		}
	})

	t.Run("native parser", func(t *testing.T) {
		_, err := exec.LookPath("bird")
		if err != nil {
			t.Skip("optional native validation requires the BIRD 2 parser")
		}
		// Only the candidate declares a device protocol. The main file selects
		// the router ID. This parser-only check never launches a daemon.
		if err := os.WriteFile(mainPath, []byte("router id 192.0.2.1;\ninclude \""+generated+"\";\n"), 0o640); err != nil {
			t.Fatal(err)
		}
		if result := runIncludeBirdCheckWith(context.Background(), runCommandInDir, mainPath, generated, bundle, configDir, -1); !result.ok {
			t.Fatalf("BIRD rejected the isolated candidate: %#v", result)
		}
		if err := os.WriteFile(resourceCandidate, []byte("not valid BIRD;\n"), 0o640); err != nil {
			t.Fatal(err)
		}
		if result := runIncludeBirdCheckWith(context.Background(), runCommandInDir, mainPath, generated, bundle, configDir, -1); result.ok {
			t.Fatal("invalid candidate unexpectedly passed; the active resource may have been used")
		}
		if target, err := os.Readlink(activeResource); err != nil || target != "versions/define.current.conf" {
			t.Fatalf("active link changed after rejected preflight: %q, %v", target, err)
		}
	})

}

func TestRouteTargetRetainsProtocolSelector(t *testing.T) {
	params := map[string]any{"table": "business", "protocolName": "static_test", "direction": "import", "target": "198.51.100.1"}
	command, valid := birdRouteQuery(params)
	if !valid || command != "show route table business for 198.51.100.1 protocol static_test all" {
		t.Fatalf("unexpected command: %s", command)
	}
	params["target"] = "1.1.1.1;shutdown"
	if _, valid := birdRouteQuery(params); valid {
		t.Fatal("unsafe target accepted")
	}
	params["target"] = "198.51.100.1"
	params["protocolName"] = ""
	if _, valid := birdRouteQuery(params); valid {
		t.Fatal("missing protocol silently expanded query")
	}
	delete(params, "direction")
	if command, valid := birdRouteQuery(params); !valid || command != "show route table business for 198.51.100.1 all" {
		t.Fatalf("table-only Pipe query failed: %s", command)
	}
}

func TestOspfProtocolStateExtensionIsReadOnlyAndBackwardCompatible(t *testing.T) {
	var queries []string
	query := func(command string, verbose bool) commandResult {
		queries = append(queries, command)
		if strings.HasPrefix(command, "show protocols all") && verbose {
			return commandResult{ok: true, stdout: "1002-test_ospf OSPF master4 up 00:00 Alone\n"}
		}
		if command == "show ospf test_ospf" && !verbose {
			return commandResult{ok: true, stdout: "test_ospf:\nNumber of areas: 1\n Area: 0.0.0.0 (0)\n  Number of interfaces: 1\n  Number of neighbors: 0\n"}
		}
		if command == "show ospf query_fail" {
			return commandResult{ok: false, stderr: "OSPF state unavailable", code: 1}
		}
		t.Fatalf("unexpected query: %q", command)
		return commandResult{}
	}
	params := map[string]any{"protocolName": "test_ospf"}
	legacy := birdProtocolTaskWith(params, result{}, query)
	if !legacy.OK || strings.Contains(legacy.Stdout, "BIRDBOX-OSPF-STATE") {
		t.Fatalf("legacy response changed: %#v", legacy)
	}
	params["ospfState"] = true
	current := birdProtocolTaskWith(params, result{}, query)
	if !current.OK || !strings.Contains(current.Stdout, "---BIRDBOX-OSPF-STATE---\nstatus=0\n") || !strings.Contains(current.Stdout, "Number of neighbors: 0") {
		t.Fatalf("missing native OSPF statistics: %#v", current)
	}
	params["protocolName"] = "query_fail"
	failed := birdProtocolTaskWith(params, result{}, query)
	if !failed.OK || !strings.Contains(failed.Stdout, "status=1\nOSPF state unavailable") {
		t.Fatalf("state query failure hid protocol state: %#v", failed)
	}
	for _, name := range []string{"", "bad; configure", "one\ntwo"} {
		params["protocolName"] = name
		rejected := birdProtocolTaskWith(params, result{}, query)
		if rejected.OK || rejected.Code != "INVALID_PROTOCOL" {
			t.Fatalf("accepted invalid selector: %q", name)
		}
	}
	if len(queries) != 5 {
		t.Fatalf("invalid selectors reached the command executor: %v", queries)
	}
}

func TestLegacyPreflightUsesStagedResourcesAndOnlyRewritesLiveIncludes(t *testing.T) {
	for _, mode := range []string{"missing", "file", "symlink"} {
		t.Run(mode, func(t *testing.T) {
			base := t.TempDir()
			generated := filepath.Join(base, "bird.conf")
			name := "define_test.conf"
			active := filepath.Join(base, "resources", name)
			untouched := "# include \"" + active + "\";\n" + "define NOTE = \"" + active + "\";\n"
			bundle := birdBundle{
				Main:      untouched + "include \"" + active + "\";\n",
				Resources: []birdResource{{RelativePath: name, Content: "define TEST = [ 192.0.2.0/24 ];\n"}},
			}
			if err := stageResources(bundle, base, -1); err != nil {
				t.Fatal(err)
			}
			if _, err := stageMain(bundle, generated, "legacy", -1); err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "file":
				if err := os.WriteFile(active, []byte("old"), 0600); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.Symlink("versions/old.conf", active); err != nil {
					t.Fatal(err)
				}
			}
			check, _, dir, err := prepareIncludeValidationConfig("", generated, bundle, base, -1)
			if err != nil {
				t.Fatal(err)
			}
			defer os.RemoveAll(dir)
			candidate, err := filepath.EvalSymlinks(active + ".candidate")
			if err != nil {
				t.Fatal(err)
			}
			content, err := os.ReadFile(check)
			if err != nil || string(content) != untouched+"include \""+candidate+"\";\n" {
				t.Fatalf("wrong validation config: %q (%v)", content, err)
			}
			switch mode {
			case "missing":
				if _, err := os.Lstat(active); !os.IsNotExist(err) {
					t.Fatal("new file became active during validation")
				}
			case "file":
				if old, err := os.ReadFile(active); err != nil || string(old) != "old" {
					t.Fatal("regular file was replaced")
				}
			case "symlink":
				if target, err := os.Readlink(active); err != nil || target != "versions/old.conf" {
					t.Fatal("link changed")
				}
			}
			if err := os.WriteFile(generated+".candidate", []byte(untouched), 0600); err != nil {
				t.Fatal(err)
			}
			if _, _, dir, err := prepareIncludeValidationConfig("", generated, bundle, base, -1); err == nil {
				_ = os.RemoveAll(dir)
				t.Fatal("resource mentioned only in comments and strings must not pass preflight")
			}
		})
	}
}

func TestVersionCollectionResolvesParentsAndSkipsLinkedDirectories(t *testing.T) {
	base := t.TempDir()
	alias := filepath.Join(t.TempDir(), "birdbox")
	if err := os.Symlink(base, alias); err != nil {
		t.Fatal(err)
	}
	generated := filepath.Join(alias, "generated.conf")
	const active = "generated.conf.1111111111111111.conf"
	versions := filepath.Join(base, "versions")
	if err := os.Mkdir(versions, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(versions, active), []byte("active"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", active), generated); err != nil {
		t.Fatal(err)
	}
	gcBirdVersions(generated, alias)
	if data, err := os.ReadFile(generated); err != nil || string(data) != "active" {
		t.Fatalf("active version reached through an alias removed: %v", err)
	}

	external := t.TempDir()
	owned := filepath.Join(external, "define_private.9999999999999999.conf")
	if err := os.WriteFile(owned, []byte("preserve"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(base, "resources"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, filepath.Join(base, "resources", "versions")); err != nil {
		t.Fatal(err)
	}
	gcBirdVersions(generated, alias)
	if _, err := os.Stat(owned); err != nil {
		t.Fatalf("garbage collection crossed a directory symlink: %v", err)
	}
}

func TestBirdPathPinsApplyToStatusAccessAndDeployment(t *testing.T) {
	dir := t.TempDir()
	params := map[string]any{
		"deploymentMode": "include", "baseDirectory": dir, "mainConfigPath": filepath.Join(dir, "bird.conf"),
		"generatedConfigPath": filepath.Join(dir, "generated.conf"), "socketPath": filepath.Join(dir, "bird.ctl"),
	}
	pins := map[string]string{
		"mainConfigPath": "BIRDBOX_ALLOWED_MAIN_CONFIG", "generatedConfigPath": "BIRDBOX_ALLOWED_GENERATED_CONFIG",
		"socketPath": "BIRDBOX_ALLOWED_SOCKET",
	}
	for key, setting := range pins {
		t.Setenv(setting, params[key].(string))
	}
	if _, _, _, _, _, err := birdPaths(params); err != nil {
		t.Fatal(err)
	}
	for key, setting := range pins {
		original := params[key]
		params[key] = filepath.Join(dir, "wrong")
		if _, _, _, _, _, err := birdPaths(params); err == nil || !strings.Contains(err.Error(), setting) {
			t.Fatalf("%s deployment check: %v", key, err)
		}
		methods := []string{"bird.access"}
		if key == "socketPath" {
			methods = append(methods, "bird.inspect", "bird.ospf", "bird.routes", "bird.protocol", "bird.protocol_state")
		}
		for _, method := range methods {
			got := birdTaskStructured(context.Background(), method, params, result{})
			if got.OK || !strings.Contains(got.Stderr, setting) || strings.Contains(got.Stderr, dir) {
				t.Errorf("%s did not enforce %s before accessing the node: %+v", method, setting, got)
			}
		}
		params[key] = original
	}
}

func TestBirdManagedPathsCannotOverlapOperatorFiles(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", "")
	t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", "")
	t.Setenv("BIRDBOX_ALLOWED_SOCKET", "")
	generated := filepath.Join(dir, "generated.conf")
	main := filepath.Join(dir, "bird.conf")
	socket := filepath.Join(dir, "bird.ctl")
	params := map[string]any{
		"deploymentMode": "include", "baseDirectory": dir, "mainConfigPath": main,
		"generatedConfigPath": generated, "socketPath": socket, "config": "reviewed",
	}
	for _, name := range []string{
		"generated.conf", "generated.conf.candidate", "generated.conf.rollback", "generated.conf.rollback.json",
		"versions/generated.conf.0123456789abcdef.conf",
		"resources/define_local.conf", "resources/define_local.conf.candidate", "resources/define_local.conf.rollback",
		"resources/versions/define_local.0123456789abcdef.conf.tmp",
	} {
		for _, key := range []string{"mainConfigPath", "socketPath"} {
			original := params[key]
			params[key] = filepath.Join(dir, name)
			if _, _, _, _, _, err := birdPaths(params); err == nil {
				t.Errorf("%s accepted colliding file %s", key, name)
			}
			params[key] = original
		}
	}
	for _, name := range []string{
		"generated.conf.example", "resources/define_local.conf.manual", "versions/other.conf.0123456789abcdef.conf",
	} {
		if err := checkIncludePaths(filepath.Join(dir, name), generated, socket); err != nil {
			t.Errorf("unexpected conflict for %s: %v", name, err)
		}
	}
	params["baseDirectory"] = filepath.Join(dir, "unexpected")
	if _, _, _, _, _, err := birdPaths(params); err == nil {
		t.Fatal("resource path unrelated to generated file")
	}
	for _, reserved := range []string{"/etc/birdbox/source-policy-rules.json", "/usr/local/bin/birdbox-agent.prev"} {
		if err := checkIncludePaths(main, reserved, socket); err == nil {
			t.Errorf("accepted Agent state file %s", reserved)
		}
	}
}
