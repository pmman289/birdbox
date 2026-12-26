package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
)

type rulePlan struct {
	existing []ipRuleInput
	add      []ipRuleInput
	remove   []ipRuleInput
}

func (p rulePlan) empty() bool { return len(p.remove) == 0 && len(p.add) == 0 }

// Inspect all selectors at the managed priorities before saving a journal or
// changing a single rule. Leave exactly one copy of each desired tuple intact.
func (m ipRuleManager) plan(ctx context.Context, cleanup, desired []ipRuleInput) (rulePlan, error) {
	installed, err := m.list(ctx)
	if err != nil {
		return rulePlan{}, err
	}
	allowed := make(map[ipRuleInput]bool)
	priorities := make(map[int64]bool)
	for _, rule := range uniqueIPRules(cleanup, desired) {
		allowed[rule] = true
		priorities[rule.Priority] = true
	}
	missing := make(map[ipRuleInput]bool)
	for _, rule := range desired {
		missing[rule] = true
	}
	var plan rulePlan
	for _, raw := range installed {
		var priority int64
		if value, ok := raw["priority"]; ok {
			if string(value) == "null" || json.Unmarshal(value, &priority) != nil {
				return rulePlan{}, errors.New("cannot determine installed IPv4 rule priority")
			}
		}
		if !priorities[priority] {
			continue
		}
		rule, valid := installedIPRule(raw)
		if !valid || !allowed[rule] {
			return rulePlan{}, fmt.Errorf("policy rule priority %d conflicts with an unmanaged rule; no rules changed", priority)
		}
		plan.existing = append(plan.existing, rule)
		if missing[rule] {
			delete(missing, rule)
		} else {
			plan.remove = append(plan.remove, rule)
		}
	}
	for _, rule := range desired {
		if missing[rule] {
			plan.add = append(plan.add, rule)
			delete(missing, rule)
		}
	}
	return plan, nil
}

var errRuleDelete = errors.New("remove IPv4 policy rule")

func (m ipRuleManager) execute(ctx context.Context, p rulePlan) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.empty() {
		return nil
	}
	// Install gateway exceptions before routing matching sources through the
	// policy table. Keep old exceptions until their source rules are gone.
	change := func(rules []ipRuleInput, action string, gateways bool) error {
		for _, rule := range rules {
			if (rule.Destination != "") != gateways {
				continue
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if result := m.run(ctx, ipRuleArgs(action, rule)); !result.ok {
				reason := strings.TrimSpace(result.stderr + result.stdout)
				if action == "del" {
					return fmt.Errorf("%w: %s", errRuleDelete, reason)
				}
				return fmt.Errorf("add IPv4 policy rule: %s", reason)
			}
		}
		return nil
	}
	if err := change(p.add, "add", true); err != nil {
		return err
	}
	if err := change(p.remove, "del", false); err != nil {
		return err
	}
	if err := change(p.add, "add", false); err != nil {
		return err
	}
	if err := change(p.remove, "del", true); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if result := m.run(ctx, []string{"-4", "route", "flush", "cache"}); !result.ok {
		return fmt.Errorf("flush IPv4 route cache: %s", strings.TrimSpace(result.stderr+result.stdout))
	}
	return ctx.Err()
}

// Only the preflight of a new forward operation may certify that the kernel
// and its committed restart snapshot are untouched. A retry of a transaction
// that already obtained a checkpoint has an uncertain previous outcome.
type ipRulesUnchanged struct{ error }

func (e ipRulesUnchanged) Unwrap() error { return e.error }

func (m ipRuleManager) apply(ctx context.Context, remove, desired []ipRuleInput) error {
	return m.reconcile(ctx, remove, desired, nil)
}

type saveRuleBaseline func(previous ipRuleState, first bool) error

func (m ipRuleManager) reconcile(ctx context.Context, remove, desired []ipRuleInput, prepare saveRuleBaseline) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	previous, err := m.readSaved()
	first := errors.Is(err, os.ErrNotExist)
	if err != nil && !first {
		return err
	}
	desired = uniqueIPRules(desired)
	if err := validateSavedIPRules(desired, maxManagedIPRules); err != nil {
		return err
	}
	if err := validateSavedIPRules(remove, maxManagedIPRules); err != nil {
		return err
	}
	cleanup := uniqueIPRules(previous.Cleanup, previous.Rules, remove, desired)
	plan, err := m.plan(ctx, cleanup, desired)
	if err != nil {
		return ipRulesUnchanged{err}
	}
	if first {
		// An SSH migration may already have matching rules but no Agent snapshot.
		// If this first takeover fails, restore those exact pre-existing tuples.
		previous = ipRuleState{Version: 1, NodeID: m.nodeID, Rules: uniqueIPRules(plan.existing)}
	}
	committed := ipRuleState{Version: 1, NodeID: m.nodeID, Rules: desired}
	if err := ctx.Err(); err != nil {
		return err
	}
	if prepare != nil {
		if err := prepare(previous, first); err != nil {
			return ipRulesUnchanged{err}
		}
	}
	if plan.empty() {
		if !first && len(previous.Cleanup) == 0 && slices.Equal(previous.Rules, desired) {
			return nil
		}
		return m.save(committed)
	}
	pending := previous
	pending.Cleanup = cleanup
	if err := m.save(pending); err != nil {
		return fmt.Errorf("save policy rule recovery journal before applying: %w", err)
	}
	err = m.execute(ctx, plan)
	if err == nil {
		if saveErr := m.save(committed); saveErr == nil {
			return nil
		} else {
			err = fmt.Errorf("save applied policy rules: %w", saveErr)
		}
	}
	// On an expired deadline leave the durable journal for recovery. A timed
	// out operation must not continue competing with the controller's rollback.
	undo, rollbackErr := m.plan(ctx, cleanup, previous.Rules)
	if rollbackErr == nil {
		rollbackErr = m.execute(ctx, undo)
	}
	if rollbackErr != nil {
		return fmt.Errorf("%w; rule rollback failed (restart recovery pending): %v", err, rollbackErr)
	}
	if errors.Is(err, errRuleDelete) && undo.empty() {
		// A failed deletion has an uncertain outcome. Retain its cleanup record
		// until an independent restart or subsequent apply observes the kernel.
		return fmt.Errorf("%w; rule removal recovery pending", err)
	}
	previous.Cleanup = nil
	if saveErr := m.save(previous); saveErr != nil {
		return fmt.Errorf("%w; save restored policy rules: %v", err, saveErr)
	}
	return err
}
