package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

func inspectIPRulesTask(ctx context.Context, params map[string]any, r result) result {
	integers := func(value any, limit int, valid func(int64) bool) ([]int64, error) {
		items, ok := value.([]any)
		if !ok || len(items) > limit {
			return nil, fmt.Errorf("invalid policy inspection scope")
		}
		values := make([]int64, 0, len(items))
		for _, item := range items {
			number, ok := item.(float64)
			if !ok || number != float64(int64(number)) || !valid(int64(number)) {
				return nil, fmt.Errorf("invalid policy inspection selector")
			}
			values = append(values, int64(number))
		}
		return values, nil
	}
	tables, err := integers(params["tables"], 64, func(n int64) bool { return n > 0 && n <= 2147483647 && n != 253 && n != 254 && n != 255 })
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_IP_RULE_INSPECTION"
		return r
	}
	priorities, err := integers(params["priorities"], maxManagedIPRules, func(n int64) bool { return n > 0 && n <= 32765 })
	if err != nil {
		r.Stderr, r.Code = err.Error(), "INVALID_IP_RULE_INSPECTION"
		return r
	}
	return newIPRuleManager(r.NodeID).inspect(ctx, tables, priorities, r)
}

func (m ipRuleManager) inspect(ctx context.Context, tables, priorities []int64, r result) result {
	// Capture the rule list and its journal together. Querying route tables
	// can take much longer and must not keep writers waiting on the gate.
	unlock, err := lockIPRules(ctx)
	if err != nil {
		r.Stderr, r.Code = err.Error(), "TIMEOUT"
		return r
	}
	rawRules, err := m.list(ctx)
	state, savedErr := m.readSaved()
	unlock()
	if err != nil {
		r.Stderr, r.Code = err.Error(), "IP_RULE_INSPECTION_FAILED"
		return r
	}
	wanted := make(map[int64]bool)
	for _, priority := range priorities {
		wanted[priority] = true
	}
	rules := make([]ipRuleInput, 0)
	raw := make([]map[string]json.RawMessage, 0)
	rawBudget := 512 * 1024
	for _, value := range rawRules {
		var priority int64
		_ = json.Unmarshal(value["priority"], &priority)
		if !wanted[priority] {
			continue
		}
		if rule, valid := installedIPRule(value); valid {
			rules = append(rules, rule)
		}
		if len(raw) < 200 && rawBudget > 0 {
			for key, field := range value {
				rawBudget -= len(key) + len(field) + 4
			}
			if rawBudget >= 0 {
				raw = append(raw, value)
			}
		}
	}
	type tableResult struct {
		Table     int64             `json:"table"`
		Routes    []json.RawMessage `json:"routes"`
		Truncated bool              `json:"truncated"`
		Error     *string           `json:"error"`
	}
	results := make([]tableResult, 0, len(tables))
	for _, table := range tables {
		if err := ctx.Err(); err != nil {
			r.Stderr, r.Code = err.Error(), "TIMEOUT"
			return r
		}
		entry := tableResult{Table: table, Routes: []json.RawMessage{}}
		output := m.run(ctx, []string{"-j", "-4", "route", "show", "table", strconv.FormatInt(table, 10)})
		if !output.ok && ctx.Err() == nil && !strings.Contains(output.stderr, "FIB table does not exist") {
			text := m.run(ctx, []string{"-4", "route", "show", "table", strconv.FormatInt(table, 10)})
			if text.ok {
				routes, err := parseTextIPRoutes(text.stdout)
				if err == nil {
					data, _ := json.Marshal(routes)
					output = commandResult{ok: true, stdout: string(data)}
				}
			}
		}
		if !output.ok {
			if !strings.Contains(output.stderr, "FIB table does not exist") {
				message := truncateUTF8(strings.TrimSpace(output.stderr+output.stdout), 1024)
				if message == "" {
					message = "kernel route query failed"
				}
				entry.Error = &message
			}
		} else if err := json.Unmarshal([]byte(output.stdout), &entry.Routes); err != nil || entry.Routes == nil {
			message := "invalid kernel route response"
			entry.Error = &message
			entry.Routes = []json.RawMessage{}
		}
		// Cap retained bytes as well as rows. A short slice of a large array
		// would otherwise keep every route alive through the final marshal.
		budget := (4 * 1024 * 1024) / len(tables)
		for i, route := range entry.Routes {
			budget -= len(route) + 1
			if i == 200 || budget < 0 {
				entry.Routes, entry.Truncated = append([]json.RawMessage{}, entry.Routes[:i]...), true
				break
			}
		}
		results = append(results, entry)
	}
	persistence := map[string]any{"state": "ready", "rules": 0, "error": nil}
	if errors.Is(savedErr, os.ErrNotExist) {
		persistence["state"] = "missing"
	} else if savedErr != nil {
		persistence["state"], persistence["error"] = "error", savedErr.Error()
	} else {
		persistence["rules"] = len(state.Rules)
		if len(state.Cleanup) > 0 {
			persistence["state"] = "pending"
		}
	}
	data, err := json.Marshal(map[string]any{"rules": rules, "rawRules": raw, "tables": results, "persistence": persistence})
	if err != nil {
		r.Stderr, r.Code = err.Error(), "IP_RULE_INSPECTION_FAILED"
		return r
	}
	if len(data) > maxResultStdout {
		r.Stderr, r.Code = "policy inspection result exceeds output limit", "OUTPUT_LIMIT"
		return r
	}
	r.OK, r.Stdout = true, string(data)
	return r
}
