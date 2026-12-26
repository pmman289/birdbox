package main

import (
	"context"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestRulePlanIsIdempotentAndPreservesUnchangedRules(t *testing.T) {
	ctx := context.Background()
	m, kernel := setupIPRuleManager(t)
	var calls []string
	m.run = func(ctx context.Context, args []string) commandResult {
		calls = append(calls, strings.Join(args, " "))
		return kernel.run(ctx, args)
	}
	initial := []ipRuleInput{testSourceRule, testGatewayRule}
	if err := m.apply(ctx, nil, initial); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 4 || !strings.Contains(calls[1], "to 192.0.2.1/32 table main") {
		t.Fatalf("gateway exception must be installed first: %v", calls)
	}
	snapshot, err := os.Stat(m.path)
	if err != nil {
		t.Fatal(err)
	}
	calls = nil
	if err := m.apply(ctx, initial, initial); err != nil {
		t.Fatal(err)
	}
	if err := m.restore(ctx); err != nil {
		t.Fatal(err)
	}
	current, err := os.Stat(m.path)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(snapshot, current) || !reflect.DeepEqual(calls, []string{"-j -4 rule show", "-j -4 rule show"}) {
		t.Fatalf("unchanged rules caused side effects: %v", calls)
	}
	calls = nil
	changed := testSourceRule
	changed.Table++
	if err := m.apply(ctx, initial, []ipRuleInput{changed, testGatewayRule}); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 4 || !strings.Contains(calls[1], "del priority 10000") || !strings.Contains(calls[2], "add priority 10000") {
		t.Fatalf("untouched gateway changed: %v", calls)
	}
	kernel.rules = append(kernel.rules, ruleJSON(changed))
	before := kernel.mutations
	if err := m.restore(ctx); err != nil {
		t.Fatal(err)
	}
	if kernel.mutations-before != 1 || len(kernel.rules) != 2 {
		t.Fatalf("cleanup did not remove exactly one duplicate: %v", kernel.rules)
	}
}

func TestFirstTakeoverFailurePreservesManagedRulesAlreadyOnTheNode(t *testing.T) {
	m, kernel := setupIPRuleManager(t)
	kernel.rules = []map[string]any{ruleJSON(testSourceRule)}
	kernel.failAdds = 1
	updated := testSourceRule
	updated.Table++
	if err := m.apply(context.Background(), []ipRuleInput{testSourceRule}, []ipRuleInput{updated}); err == nil {
		t.Fatal("simulated failure was ignored")
	}
	state, err := m.readSaved()
	if err != nil || !reflect.DeepEqual(state.Rules, []ipRuleInput{testSourceRule}) || len(state.Cleanup) != 0 || !reflect.DeepEqual(kernel.rules, []map[string]any{ruleJSON(testSourceRule)}) {
		t.Fatalf("lost a pre-existing rule: state=%+v kernel=%+v err=%v", state, kernel.rules, err)
	}
}

func TestRuleConflictsAreRejectedBeforeWritingAnyJournal(t *testing.T) {
	for _, extra := range []map[string]any{
		{"src": false}, {"to": "198.51.100.0/24"}, {"dst": "all", "dstlen": 8}, {"srclen": 24}, {"srclen": nil}, {"priority": "10000"},
	} {
		m, kernel := setupIPRuleManager(t)
		rule := ruleJSON(testSourceRule)
		for key, value := range extra {
			rule[key] = value
		}
		kernel.rules = []map[string]any{rule}
		if err := m.apply(context.Background(), nil, []ipRuleInput{testSourceRule}); err == nil {
			t.Fatalf("accepted malformed selector %v", extra)
		}
		if _, err := os.Stat(m.path); !os.IsNotExist(err) || kernel.mutations != 0 {
			t.Fatalf("conflict created a recovery journal or touched rules: %v", extra)
		}
	}
	for _, extra := range []map[string]any{{"destination": false}, {"kind": 1}} {
		extra["priority"], extra["table"], extra["source"] = float64(10000), float64(200), "198.18.0.1/32"
		if _, err := parseIPRule(extra); err == nil {
			t.Fatalf("accepted malformed rule %v", extra)
		}
	}
}

func TestRuleGateRespectsCallerCancellation(t *testing.T) {
	release, err := lockIPRules(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := lockIPRules(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked call ignored its deadline: %v", err)
	}
}

func TestInterruptedRuleChangeLeavesRestorableSnapshot(t *testing.T) {
	m, kernel := setupIPRuleManager(t)
	if err := m.apply(context.Background(), nil, []ipRuleInput{testSourceRule}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m.run = func(ctx context.Context, args []string) commandResult {
		if ctx.Err() != nil {
			t.Fatal("issued command past cancellation")
		}
		response := kernel.run(ctx, args)
		if args[2] == "del" {
			cancel()
		}
		return response
	}
	updated := testSourceRule
	updated.Table++
	if err := m.apply(ctx, nil, []ipRuleInput{updated}); err == nil {
		t.Fatal("cancellation ignored")
	}
	state, err := m.readSaved()
	if err != nil || len(state.Cleanup) != 2 || !reflect.DeepEqual(state.Rules, []ipRuleInput{testSourceRule}) {
		t.Fatalf("incomplete journal: %+v, %v", state, err)
	}
	m.run = kernel.run
	if err := m.restore(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(kernel.rules, []map[string]any{ruleJSON(testSourceRule)}) {
		t.Fatalf("rule not restored: %+v", kernel.rules)
	}
}
