package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestBirdOperationContract(t *testing.T) {
	var cases []struct {
		Op   string
		Args map[string]any
		Text string
	}
	data, err := os.ReadFile("testdata/bird_operations.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	covered := make(map[string]bool)
	for _, c := range cases {
		method, other := birdQueryMethod, birdControlMethod
		if birdControls[c.Op] != "" {
			method, other = other, method
		}
		input := map[string]any{"op": c.Op, "args": c.Args}
		got, err := parseBirdOperation(method, input)
		if (c.Text == "") != (err != nil) || got.text != c.Text {
			t.Errorf("%s %v = %q %v, want %q", c.Op, c.Args, got.text, err, c.Text)
		}
		if _, err := parseBirdOperation(other, input); err == nil {
			t.Errorf("%s allowed on %s", c.Op, other)
		}
		if c.Text != "" {
			covered[c.Op] = true
		}
	}
	if len(covered) != len(birdQueries)+len(birdControls) {
		t.Fatal("catalog coverage incomplete")
	}
	if !readOnlyTask(birdQueryMethod) || !readOnlyTask(birdCompareMethod) || readOnlyTask(birdControlMethod) || !drainsOnShutdown(birdControlMethod) {
		t.Fatal("incorrect execution slot")
	}
}

func TestBirdOperationServices(t *testing.T) {
	for _, tc := range []struct {
		op      string
		systemd bool
		exe     string
		args    []string
	}{
		{"service-stop", true, "systemctl", []string{"--no-pager", "--no-ask-password", "stop", "bird.service"}},
		{"logs", true, "journalctl", []string{"--no-pager", "-q", "-u", "bird.service", "-o", "short-iso", "-n", "10"}},
		{"service-start", false, "/etc/init.d/bird", []string{"start"}},
		{"service-disable", false, "/etc/init.d/bird", []string{"disable"}},
	} {
		count := 0
		run := func(_ context.Context, exe string, args []string, d time.Duration, b int64) commandResult {
			count++
			if exe != tc.exe || !reflect.DeepEqual(args, tc.args) || d > birdConfigureTimeout || d <= 0 || b > maintenanceOutputLimit {
				t.Fatalf("unexpected service call %q %v", exe, args)
			}
			return commandResult{ok: true}
		}
		out := birdServiceCommand(context.Background(), birdOperation{op: tc.op, lines: "10"}, "bird", tc.systemd, run)
		if !out.ok || count != 1 {
			t.Errorf("missing service action: %+v", tc)
		}
	}
}

func TestBirdOperationFileComparison(t *testing.T) {
	root := t.TempDir()
	main, generated := filepath.Join(root, "bird.conf"), filepath.Join(root, "managed.conf")
	contents := []byte("define X = 42;\n")
	if err := os.WriteFile(generated, contents, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(main, []byte(fmt.Sprintf("protocol device {}\ninclude %q;\n", generated)), 0600); err != nil {
		t.Fatal(err)
	}
	sum := fmt.Sprintf("%x", sha256.Sum256(contents))
	expected := []any{map[string]any{"name": "main", "sha256": sum}, map[string]any{"name": "define_TEST.conf", "sha256": sum}}
	input := map[string]any{"socketPath": filepath.Join(root, "socket"), "mainConfigPath": main, "generatedConfigPath": generated, "expected": expected}
	run := func() result { return compareBirdFiles(context.Background(), input, main, generated, result{}) }
	if got := run(); !got.OK || got.Stdout != "match\nmissing\nincluded" {
		t.Fatalf("invalid comparison: %+v", got)
	}
	if err := os.WriteFile(generated, []byte("changed locally"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := run(); !got.OK || got.Stdout != "different\nmissing\nincluded" || strings.Contains(got.Stderr, "changed locally") {
		t.Fatal(got)
	}
	input["bind"] = true
	guard := func() any {
		got := run()
		if !got.OK {
			t.Fatal(got)
		}
		lines := strings.Split(got.Stdout, "\n")
		if len(lines) != 4 || !digestFormat.MatchString(lines[3]) || strings.Contains(got.Stdout, sum) {
			t.Fatal(got)
		}
		return map[string]any{"expected": expected, "stamp": lines[3]}
	}
	matches := func(g any) bool { return sameBirdFiles(context.Background(), g, main, generated) }
	first := guard()
	if !matches(first) || matches(nil) {
		t.Fatal("unmodified guard mismatch")
	}
	if err := os.WriteFile(generated, []byte("different again"), 0600); err != nil {
		t.Fatal(err)
	}
	if matches(first) {
		t.Fatal("two drifted files shared a guard")
	}
	second := guard()
	if err := os.WriteFile(main, []byte(fmt.Sprintf("# changed\nprotocol device {}\ninclude %q;\n", generated)), 0600); err != nil {
		t.Fatal(err)
	}
	if matches(second) {
		t.Fatal("operator changed main config")
	}
	third := guard()
	if err := os.Remove(main); err != nil {
		t.Fatal(err)
	}
	if matches(third) || run().OK {
		t.Fatal("missing main accepted")
	}
	delete(input, "bind")
	expected[1] = map[string]any{"name": "../other", "sha256": sum}
	if got := run(); got.OK || got.Code != "INVALID_BIRD_FILES" {
		t.Fatal("unexpected file accepted")
	}
}

func TestBirdOperationServiceBinding(t *testing.T) {
	if defaultBirdServicePaths("/etc/bird/other.conf", "/run/bird/bird.ctl") || defaultBirdServicePaths("/etc/bird/bird.conf", "/run/other.ctl") {
		t.Fatal("unrelated daemon")
	}
	if !defaultBirdServicePaths("/etc/bird.conf", "/var/run/bird.ctl") || !defaultBirdServicePaths("/etc/bird/bird.conf", "/run/bird/bird.ctl") {
		t.Fatal("missing standard path")
	}
	for _, name := range []string{"birdbox-agent", "bird@../../file", "bird.service", "bird2 name", "other", "bird@.group"} {
		if serviceNameFormat.MatchString(name) {
			t.Fatalf("invalid service name %q", name)
		}
	}
}

func stableFixtureBird(context.Context, string) error { return nil }

func TestBirdOperationReadiness(t *testing.T) {
	ready := "0001 BIRD 2.17.5 ready.\n0003-Daemon is up and running"
	if err := validateBirdReadiness(commandResult{ok: true, stdout: ready}); err != nil {
		t.Fatal(err)
	}
	for _, out := range []commandResult{
		{ok: true, stdout: ready + "\n0022-Configuration unconfirmed, undo in 121.3 s"},
		{ok: true, stdout: "0004-Reconfiguration in progress"},
		{ok: true, stdout: "0006-Shutdown in progress"},
		{ok: true}, {ok: false, stdout: ready},
	} {
		if err := validateBirdReadiness(out); err == nil {
			t.Fatal("invalid config state allowed", out)
		}
	}
}

func TestBirdOperationBlocksDeploymentDuringUndoTimer(t *testing.T) {
	base := t.TempDir()
	generated, main, socket := filepath.Join(base, "managed.conf"), filepath.Join(base, "bird.conf"), filepath.Join(base, "ctl")
	t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
	t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
	t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
	for path, body := range map[string]string{main: "protocol device {}\ninclude \"" + generated + "\";\n", generated: "live", generated + ".candidate": "unrelated", socket: ""} {
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()
	bundle := birdBundle{Main: "new candidate"}
	params := map[string]any{"deploymentMode": "include", "mainConfigPath": main, "socketPath": socket, "generatedConfigPath": generated, "baseDirectory": base, "config": bundle.Main, "deploymentId": "blocked"}
	blocked := func(_ context.Context, s string) error {
		if s != socket {
			t.Fatal("unexpected socket")
		}
		return validateBirdReadiness(commandResult{ok: true, stdout: "0003-Daemon is up and running\n0022-Configuration unconfirmed, undo in 61.5 s"})
	}
	if got := stageBirdTaskWith(ctx, params, result{}, blocked, nil); got.OK || got.Code != "BIRD_CONFIG_BUSY" {
		t.Fatal(got)
	}
	if got := recordBirdStage(generated, "blocked", bundleFingerprint(bundle), result{OK: true}); !got.OK {
		t.Fatal(got)
	}
	if got := (birdConfigCommands{ready: blocked}).change(ctx, params, result{}, false); got.OK || got.Code != "APPLY_NOT_STARTED" || !strings.Contains(got.Stderr, "等待重载确认") {
		t.Fatal(got)
	}
	// Delayed requests cannot resurrect this ID once the timer clears.
	if got := stageBirdTaskWith(ctx, params, result{}, stableFixtureBird, nil); got.OK || got.Code != "STAGE_FAILED" {
		t.Fatal(got)
	}
	if got := (birdConfigCommands{ready: stableFixtureBird}).change(ctx, params, result{}, false); got.OK || !strings.Contains(got.Stderr, "rolled-back") {
		t.Fatal(got)
	}
	for path, want := range map[string]string{generated: "live", generated + ".candidate": "unrelated"} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Fatal(string(got), err)
		}
	}
}

func TestBirdOperationConfirmsServiceIdentityAtDispatch(t *testing.T) {
	for _, tc := range []struct {
		binding any
		name    string
		systemd bool
		want    bool
	}{
		{"systemd/bird.service", "bird", true, true},
		{"systemd/bird@edge.service", "bird@edge", true, true},
		{"systemd/bird2.service", "bird", true, false},
		{"procd/bird2", "bird2", false, true},
		{"procd/bird2", "bird", false, false},
		{"procd/bird", "bird", true, false},
		{"procd/bird@edge", "bird@edge", false, false},
		{false, "bird", false, false},
		{nil, "bird", true, false},
	} {
		if matchesServiceBinding(tc.binding, tc.name, tc.systemd) != tc.want {
			t.Errorf("unexpected service binding %#v", tc)
		}
	}
}

func TestBirdOperationDispatchAndRevalidation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	main, generated, socket := filepath.Join(dir, "bird.conf"), filepath.Join(dir, "managed.conf"), filepath.Join(dir, "ctl")
	t.Setenv("BIRDBOX_ALLOWED_MAIN_CONFIG", main)
	t.Setenv("BIRDBOX_ALLOWED_GENERATED_CONFIG", generated)
	t.Setenv("BIRDBOX_ALLOWED_SOCKET", socket)
	put := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put(main, fmt.Sprintf("protocol device {}\ninclude %q;\n", generated))
	put(generated, "# test\n")
	ready := "0003-Daemon is up and running"
	name := "bird"
	var invocations []string
	engine := birdMaintenance{
		run: func(_ context.Context, prog string, args []string, timeout time.Duration, limit int64) commandResult {
			if timeout <= 0 || timeout > birdConfigureTimeout || limit <= 0 || limit > maintenanceOutputLimit {
				t.Fatal("invalid command budgets")
			}
			call := prog + " " + strings.Join(args, " ")
			invocations = append(invocations, call)
			if strings.HasSuffix(call, " -v configure status") {
				return commandResult{ok: true, stdout: ready}
			}
			return commandResult{ok: true, stdout: call}
		},
		page: func(_ context.Context, s, query string, offset, limit, maxBytes int, verbose bool) commandResult {
			if s != socket || offset != 200 || limit != 100 || maxBytes != maintenanceOutputLimit || !verbose {
				t.Fatal("incorrect page request")
			}
			invocations = append(invocations, query)
			return commandResult{ok: true, stdout: "paged"}
		},
		service: func(path, s string) (string, bool, error) {
			if path != main || s != socket {
				t.Fatal("service changed paths")
			}
			return name, true, nil
		},
	}
	dispatch := func(method, op string, args, extra map[string]any) result {
		t.Helper()
		params := map[string]any{"mainConfigPath": main, "generatedConfigPath": generated, "socketPath": socket}
		if method != birdCompareMethod {
			if args == nil {
				args = map[string]any{}
			}
			params["op"], params["args"] = op, args
		}
		for key, value := range extra {
			params[key] = value
		}
		invocations = nil
		return engine.execute(ctx, method, socket, params, result{})
	}
	query := func(op string, args map[string]any) string {
		t.Helper()
		out := dispatch(birdQueryMethod, op, args, nil)
		if !out.OK || len(invocations) != 1 {
			t.Fatalf("query %s: %+v %v", op, out, invocations)
		}
		return out.Stdout
	}
	if query("disk-check", nil) != "bird -p -c "+main || query("status", nil) != "birdc -s "+socket+" -v show status" ||
		query("routes", map[string]any{"page": "3"}) != "paged" || invocations[0] != "show route" ||
		query("routes", map[string]any{"summary": "count"}) != "birdc -s "+socket+" -v show route count" {
		t.Fatalf("incorrect query dispatch: %v", invocations)
	}
	if !strings.HasPrefix(query("service-status", nil), "Manager=systemd\nUnit=bird.service\n") {
		t.Fatal("wrong unit")
	}
	if got := dispatch(birdQueryMethod, "status", nil, map[string]any{"mainConfigPath": main + ".other"}); got.OK || got.Code != "INVALID_BIRD_INSTANCE" || len(invocations) > 0 {
		t.Fatal(got)
	}
	expected := []any{map[string]any{"name": "main", "sha256": fmt.Sprintf("%x", sha256.Sum256([]byte("# test\n")))}}
	compare := dispatch(birdCompareMethod, "", nil, map[string]any{"expected": expected, "bind": true})
	rows := strings.Split(compare.Stdout, "\n")
	if !compare.OK || len(rows) != 3 || rows[0] != "match" || rows[1] != "included" || len(invocations) > 0 {
		t.Fatalf("bad comparison: %+v", compare)
	}
	guard := map[string]any{"expected": expected, "stamp": rows[2]}
	checks := map[string]any{"guard": guard, "binding": "systemd/bird.service"}
	restart := func() result { return dispatch(birdControlMethod, "service-restart", nil, checks) }
	if got := restart(); !got.OK || len(invocations) != 2 || !strings.HasSuffix(got.Stdout, " restart bird.service") {
		t.Fatalf("%+v %v", got, invocations)
	}
	name = "bird2"
	if got := restart(); got.OK || got.Code != "BIRD_SERVICE_UNBOUND" || len(invocations) != 1 {
		t.Fatal(got)
	}
	name = "bird"
	ready += "\n0022-Configuration unconfirmed, undo in 30 s"
	if got := restart(); got.OK || got.Code != "BIRD_CONFIG_BUSY" || len(invocations) != 1 {
		t.Fatal(got)
	}
	if got := dispatch(birdControlMethod, "down", nil, nil); got.OK || got.Code != "BIRD_CONFIG_BUSY" || len(invocations) != 1 {
		t.Fatal(got)
	}
	ready = "0003-Daemon is up and running"
	if got := dispatch(birdControlMethod, "down", nil, nil); !got.OK || len(invocations) != 2 || !strings.HasSuffix(got.Stdout, " -v down") {
		t.Fatal(got)
	}
	release, err := lockBirdFiles(generated)
	if err != nil {
		t.Fatal(err)
	}
	busy := restart()
	release()
	if busy.OK || busy.Code != "BIRD_TRANSACTION_BUSY" || len(invocations) > 0 {
		t.Fatal(busy)
	}
	put(generated, "# modified after preview\n")
	if got := restart(); got.OK || got.Code != "BIRD_FILES_CHANGED" || len(invocations) != 1 {
		t.Fatal(got)
	}
	for _, args := range []map[string]any{nil, {"guard": guard}, {"binding": "systemd/bird.service"}, {"guard": guard, "other": true}} {
		if got := dispatch(birdControlMethod, "service-restart", nil, args); got.OK || got.Code != "INVALID_BIRD_OPERATION" || len(invocations) > 0 {
			t.Fatal(got)
		}
	}
}
