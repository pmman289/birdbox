package main

import (
	"context"
	"os"
	"reflect"
	"testing"
)

func ruleParams(id, direction string, rules ...ipRuleInput) map[string]any {
	values := []any{}
	for _, rule := range rules {
		item := map[string]any{"priority": float64(rule.Priority), "table": float64(rule.Table)}
		if rule.Source != "" {
			item["source"] = rule.Source
		} else {
			item["destination"] = rule.Destination
		}
		values = append(values, item)
	}
	return map[string]any{"deploymentId": id, "direction": direction, "removeRules": []any{}, "rules": values}
}

func TestRuleTransactionRestoresOperatorRulesAfterFirstAdoption(t *testing.T) {
	for _, extraGateway := range []bool{true, false} {
		m, kernel := setupIPRuleManager(t)
		ctx := context.Background()
		original := []map[string]any{ruleJSON(testSourceRule)}
		kernel.rules = []map[string]any{ruleJSON(testSourceRule)}
		desired := []ipRuleInput{testSourceRule}
		if extraGateway {
			desired = append(desired, testGatewayRule)
		}
		run := func(direction string) result {
			return m.task(ctx, ruleParams("a", direction, desired...), result{}, true)
		}
		for _, phase := range []string{"forward", "forward"} {
			if got := run(phase); !got.OK {
				t.Fatal(got)
			}
		}
		if !extraGateway && kernel.mutations != 0 {
			t.Fatal("exact match was rewritten")
		}
		// Reopen from disk, as after the controller lost the commit reply.
		m = ipRuleManager{nodeID: m.nodeID, path: m.path, run: kernel.run}
		if err := m.restore(ctx); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 2; i++ {
			if got := run("rollback"); !got.OK {
				t.Fatal(got)
			}
			if _, err := os.Stat(m.path); !os.IsNotExist(err) {
				t.Fatalf("unexpected ownership of restart snapshot: %v", err)
			}
			if !reflect.DeepEqual(kernel.rules, original) {
				t.Fatalf("operator rule was removed: %v", kernel.rules)
			}
		}
		if got := run("forward"); got.OK || got.Code != "IP_RULES_NOT_STARTED" {
			t.Fatal(got)
		}
	}
}

func TestRuleConflictIsDistinguishedFromFailureAfterDispatch(t *testing.T) {
	ctx := context.Background()
	for _, transactional := range []bool{false, true} {
		m, kernel := setupIPRuleManager(t)
		foreign := ruleJSON(testSourceRule)
		foreign["fwmark"] = 17
		kernel.rules = []map[string]any{foreign}
		req := ruleParams("conflict", "forward", testSourceRule)
		got := m.task(ctx, req, result{}, transactional)
		if got.OK || got.Code != "IP_RULES_NOT_STARTED" || kernel.mutations != 0 {
			t.Fatal(got)
		}
		if _, err := os.Stat(m.path); !os.IsNotExist(err) {
			t.Fatalf("conflict touched restart state: %v", err)
		}
		if transactional {
			req["direction"] = "rollback"
			if got := m.task(ctx, req, result{}, true); !got.OK || kernel.mutations != 0 {
				t.Fatal(got)
			}
		}
		kernel.rules = []map[string]any{}
		kernel.failAdds = 1
		if got := m.task(ctx, ruleParams("uncertain", "forward", testSourceRule), result{}, transactional); got.OK || got.Code != "IP_RULES_FAILED" {
			t.Fatalf("actual write failure treated as untouched: %+v", got)
		}
	}
}

func TestOversizedInventoryRepairRequiresAndRestoresACommittedSnapshot(t *testing.T) {
	m, kernel := setupIPRuleManager(t)
	ctx := context.Background()
	params := ruleParams("repair", "forward", testGatewayRule)
	params["useSavedRules"] = true
	if got := m.task(ctx, params, result{}, true); got.OK || got.Code != "IP_RULES_NOT_STARTED" || kernel.mutations != 0 {
		t.Fatalf("accepted missing snapshot: %+v", got)
	}
	if err := m.apply(ctx, nil, []ipRuleInput{testSourceRule}); err != nil {
		t.Fatal(err)
	}
	if got := m.task(ctx, params, result{}, true); !got.OK {
		t.Fatal(got)
	}
	if !reflect.DeepEqual(kernel.rules, []map[string]any{ruleJSON(testGatewayRule)}) {
		t.Fatal(kernel.rules)
	}
	changed := ruleParams("repair", "rollback", testSourceRule)
	changed["useSavedRules"] = true
	if got := m.task(ctx, changed, result{}, true); got.OK || got.Code != "IP_RULES_FAILED" {
		t.Fatal(got)
	}
	params["direction"] = "rollback"
	if got := m.task(ctx, params, result{}, true); !got.OK {
		t.Fatal(got)
	}
	state, err := m.readSaved()
	if err != nil || !reflect.DeepEqual(state.Rules, []ipRuleInput{testSourceRule}) || !reflect.DeepEqual(kernel.rules, []map[string]any{ruleJSON(testSourceRule)}) {
		t.Fatalf("failed to restore durable baseline: %+v %v %v", state, kernel.rules, err)
	}
}

func TestRuleRetryDoesNotCertifyAnEarlierAttemptAsUntouched(t *testing.T) {
	m, kernel := setupIPRuleManager(t)
	req := ruleParams("uncertain", "forward", testSourceRule)
	if got := m.task(context.Background(), req, result{}, true); !got.OK {
		t.Fatal(got)
	}
	kernel.rules[0]["fwmark"] = 17
	if got := m.task(context.Background(), req, result{}, true); got.OK || got.Code != "IP_RULES_FAILED" {
		t.Fatal(got)
	}
}
