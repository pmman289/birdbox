package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestRoutePageStreamsBeyondOriginalBuffer(t *testing.T) {
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(nil)
	page := newRoutePage(10000, 1, 4096, stop)
	feed := func(input string) {
		t.Helper()
		n, err := page.Write([]byte(input))
		if n != len(input) || err != nil {
			t.Fatalf("write %d, %v", n, err)
		}
	}
	feed("Table master6:\n")
	skipped := "2001:db8::/48 unicast [peer]\n  details " + strings.Repeat("x", 1024) + "\n"
	for i := 0; i < 10000; i++ {
		feed(skipped)
	}
	selected := "2001:db8:1::/48 unicast [wanted]\r\n  via fe80::1 on uplink.1\n"
	for i := range selected {
		feed(selected[i : i+1])
	}
	feed("2001:db8:2::/48 unicast [more]\nmore output ignored")
	expected := "---BIRDBOX-ROUTE-PAGED---\nTable master6:\n" + selected + "---BIRDBOX-ROUTE-TRUNCATED---"
	if got := page.output(); got != expected || !errors.Is(context.Cause(ctx), errPageComplete) {
		t.Fatalf("wrong page %q, status %v", got, context.Cause(ctx))
	}
}

func TestRoutePagePreservesROAAndFinalLineAndDetectsOversize(t *testing.T) {
	for _, test := range []struct {
		input string
		want  string
		cause error
	}{
		{"192.0.2.0/24-28 AS64513 [r1]\n198.51.100.0/24-28 AS64514 [r2]", "192.0.2.0/24-28 AS64513 [r1]\n---BIRDBOX-ROUTE-TRUNCATED---", errPageComplete},
		{"192.0.2.0/24 unicast [test]\n  via 192.0.2.1", "192.0.2.0/24 unicast [test]\n  via 192.0.2.1", nil},
		{strings.Repeat("x", 2048), "", errPageOverflow},
	} {
		ctx, stop := context.WithCancelCause(context.Background())
		page := newRoutePage(0, 1, 1024, stop)
		_, _ = page.Write([]byte(test.input))
		if got := page.output(); got != test.want || !errors.Is(context.Cause(ctx), test.cause) {
			t.Errorf("page %q, cause %v", got, context.Cause(ctx))
		}
		stop(nil)
	}
}

func TestRouteQueryValidationDoesNotSilentlyBroadenScope(t *testing.T) {
	for _, extra := range []map[string]any{
		{"target": false}, {"target": "fe80::1%"}, {"target": "fe80::1%eth0%1"}, {"target": "192.0.2.1%uplink"},
		{"target": "2001:db8::1%uplink"}, {"direction": "other"}, {"direction": 4}, {"protocolName": "test"}, {"protocolName": 1},
	} {
		extra["table"] = "master6"
		if _, valid := birdRouteQuery(extra); valid {
			t.Errorf("unexpected valid query: %v", extra)
		}
	}
	if command, ok := birdRouteQuery(map[string]any{"table": "master6", "target": "fe80::1%eth0.20"}); !ok || command != "show route table master6 for fe80::1%eth0.20 all" {
		t.Fatalf("lost scoped IPv6 lookup: %q", command)
	}
	for _, params := range []map[string]any{{"protocolName": true}, {"ospfState": 1}} {
		r := birdProtocolTaskWith(params, result{}, func(string, bool) commandResult { t.Fatal("invalid selector executed"); return commandResult{} })
		if r.Code != "INVALID_PROTOCOL" {
			t.Fatalf("wrong error: %+v", r)
		}
	}
}

func TestBoundedOutputsAndStructuredInspection(t *testing.T) {
	var output bytes.Buffer
	w := limitedWriter{target: &output, remaining: 3}
	n, err := w.Write([]byte("abcde"))
	if err != nil || n != 5 || output.String() != "abc" || !w.truncated {
		t.Fatalf("truncation not detected: %+v", w)
	}
	if got := truncateUTF8(strings.Repeat("路由", 100), 89); len(got) > 89 || !utf8.ValidString(got) {
		t.Fatal("invalid UTF-8 truncation")
	}
	m, kernel := setupIPRuleManager(t)
	kernel.rules = []map[string]any{ruleJSON(testSourceRule)}
	m.run = func(ctx context.Context, args []string) commandResult {
		if args[len(args)-1] == "show" {
			return kernel.run(ctx, args)
		}
		if args[len(args)-1] == "200" {
			routes := strings.Repeat(`{"dst":"default"},`, 200) + `{"dst":"192.0.2.0/24"}`
			return commandResult{ok: true, stdout: "[" + routes + "]"}
		}
		return commandResult{ok: true, stdout: "null"}
	}
	r := m.inspect(context.Background(), []int64{200, 201}, []int64{10000}, result{})
	var data struct {
		Tables []struct {
			Table     int
			Routes    []map[string]any
			Truncated bool
			Error     string
		}
	}
	if !r.OK || json.Unmarshal([]byte(r.Stdout), &data) != nil || len(data.Tables) != 2 {
		t.Fatalf("invalid output: %+v", r)
	}
	if first := data.Tables[0]; !first.Truncated || len(first.Routes) != 200 {
		t.Fatal("missing truncation marker")
	}
	if invalid := data.Tables[1]; invalid.Routes == nil || invalid.Error == "" {
		t.Fatal("malformed table treated as healthy")
	}
}

func BenchmarkRoutePageLargeOffset(b *testing.B) {
	const offset = 10000
	block := []byte(fmt.Sprintf("192.0.2.0/24 unicast [test]\n  details %s\n", strings.Repeat("x", 1024)))
	b.SetBytes(int64(len(block)) * (offset + 2))
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		page := newRoutePage(offset, 1, 4096, nil)
		for line := 0; line < offset+2; line++ {
			_, _ = page.Write(block)
		}
		if !page.done {
			b.Fatal("did not stop at next page")
		}
	}
}

func TestBirdOperationPagingPreservesVerboseNetworksAndTableContext(t *testing.T) {
	const hello = "0001 BIRD 2.17.5 ready.\n"
	const table = "     Table vpn4:\n"
	const match = "     0:64512:42 192.0.2.0/24 unicast [edge 12:00] * (100)\n     \tdev eth1\n                          blackhole [backup 11:00]\n1012-\tType: BGP\n"
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(nil)
	page := newRoutePage(2, 1, 4096, stop)
	page.verbose = true
	data := hello + "1007-Table mpls:\n     1234                 unicast [first 12:00]\n     1235                 blackhole [second 12:00]\n" + table + match + "1007-flow4 { dst 203.0.113.0/24; }  [extra 12:00]\n"
	for _, c := range []byte(data) {
		_, _ = page.Write([]byte{c})
	}
	if output := page.output(); output != "---BIRDBOX-ROUTE-PAGED---\n"+hello+table+match+"---BIRDBOX-ROUTE-TRUNCATED---" || !errors.Is(context.Cause(ctx), errPageComplete) {
		t.Fatal(output)
	}
	page = newRoutePage(100, 100, 4096, nil)
	page.verbose = true
	_, _ = page.Write([]byte(data + "8004 Stopped due to reconfiguration\n"))
	if output := page.output(); !strings.Contains(output, "8004") || strings.Contains(output, "first") {
		t.Fatal(output)
	}
}
