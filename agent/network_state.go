package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const maxManagedIPRules = 4096
const maxIPRuleSnapshot = 8 * 1024 * 1024
const fallbackIPRuleFile = "birdbox-source-policy-rules.json"

// A startup retry and the polling worker may overlap. Waiting for a previous
// mutation must respect the second request's own deadline.
var ipRulesGate = make(chan struct{}, 1)

func lockIPRules(ctx context.Context) (func(), error) {
	select {
	case ipRulesGate <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-ipRulesGate
			return nil, err
		}
		return func() { <-ipRulesGate }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Rules is the last locally committed snapshot. Cleanup is written before touching
// the kernel, so an interrupted operation can restore that snapshot on restart.
type ipRuleState struct {
	Version int           `json:"version"`
	NodeID  string        `json:"nodeId"`
	Rules   []ipRuleInput `json:"rules"`
	Cleanup []ipRuleInput `json:"cleanup,omitempty"`
}

type ipRuleManager struct {
	path   string
	nodeID string
	run    func(context.Context, []string) commandResult
}

func newIPRuleManager(nodeID string) ipRuleManager {
	path := strings.TrimSpace(os.Getenv("BIRDBOX_IP_RULES_STATE_PATH"))
	if path == "" {
		path = defaultIPRulePath("/etc")
	}
	return ipRuleManager{path: path, nodeID: nodeID, run: func(ctx context.Context, args []string) commandResult {
		return runCommand(ctx, "ip", args, 15*time.Second, 8*1024*1024)
	}}
}

func protectedRuleStorage(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid() && info.Mode().Perm()&0022 == 0
}

// A legacy SSH user may own /etc/birdbox. Keep new state in persistent
// storage outside that directory, even if its permissions later change.
// An existing unsafe snapshot must be reported, never treated as absent.
func defaultIPRulePath(etc string) string {
	dir := filepath.Join(etc, "birdbox")
	primary := filepath.Join(dir, "source-policy-rules.json")
	fallback := filepath.Join(etc, fallbackIPRuleFile)
	if _, err := os.Lstat(fallback); !os.IsNotExist(err) {
		return fallback
	}
	if info, err := os.Lstat(dir); err == nil && (!info.IsDir() || !protectedRuleStorage(info)) {
		if _, err := os.Lstat(primary); os.IsNotExist(err) {
			return fallback
		}
	}
	return primary
}

func (m ipRuleManager) checkStorage() error {
	if !absoluteSafePath(m.path) || m.nodeID == "" {
		return fmt.Errorf("invalid policy rules state path or node ID")
	}
	dir := filepath.Dir(m.path)
	info, err := os.Lstat(dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || !protectedRuleStorage(info) {
		return fmt.Errorf("unsafe policy rule state directory %s: verify owner, permissions and previous snapshot", dir)
	}
	info, err = os.Lstat(m.path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !protectedRuleStorage(info) || info.Size() > maxIPRuleSnapshot {
		return fmt.Errorf("unsafe or oversized policy rule snapshot %s", m.path)
	}
	return nil
}

func uniqueIPRules(groups ...[]ipRuleInput) []ipRuleInput {
	result := make([]ipRuleInput, 0)
	seen := make(map[ipRuleInput]bool)
	for _, rules := range groups {
		for _, rule := range rules {
			if !seen[rule] {
				result = append(result, rule)
				seen[rule] = true
			}
		}
	}
	return result
}

func validateSavedIPRules(rules []ipRuleInput, limit int) error {
	if len(rules) > limit {
		return fmt.Errorf("saved policy rule count exceeds %d", limit)
	}
	for _, rule := range rules {
		raw := map[string]any{"priority": float64(rule.Priority), "table": float64(rule.Table)}
		if rule.Source != "" {
			raw["source"] = rule.Source
		}
		if rule.Destination != "" {
			raw["destination"] = rule.Destination
		}
		parsed, err := parseIPRule(raw)
		if err != nil || parsed != rule {
			return fmt.Errorf("invalid saved policy rule: %v", err)
		}
	}
	return nil
}

func (m ipRuleManager) read() (ipRuleState, error) {
	state, err := m.readSaved()
	if errors.Is(err, os.ErrNotExist) {
		return ipRuleState{Version: 1, NodeID: m.nodeID, Rules: []ipRuleInput{}}, nil
	}
	return state, err
}

func (m ipRuleManager) readSaved() (ipRuleState, error) {
	var state ipRuleState
	if err := m.checkStorage(); err != nil {
		return state, err
	}
	file, err := os.OpenFile(m.path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return state, err
	}
	defer file.Close()
	decoder := json.NewDecoder(io.LimitReader(file, maxIPRuleSnapshot))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&state); err != nil {
		return state, fmt.Errorf("read saved policy rules: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return state, fmt.Errorf("unexpected data after saved policy rules")
	}
	if state.Version != 1 || state.NodeID != m.nodeID || state.Rules == nil {
		return state, fmt.Errorf("saved policy rules have incompatible version or node ID")
	}
	if err := validateSavedIPRules(state.Rules, maxManagedIPRules); err != nil {
		return state, err
	}
	return state, validateSavedIPRules(state.Cleanup, maxManagedIPRules*4)
}

func (m ipRuleManager) save(state ipRuleState) error {
	if err := m.checkStorage(); err != nil {
		return err
	}
	if state.Version != 1 || state.NodeID != m.nodeID || state.Rules == nil {
		return fmt.Errorf("incompatible policy rules snapshot")
	}
	if err := validateSavedIPRules(state.Rules, maxManagedIPRules); err != nil {
		return err
	}
	if err := validateSavedIPRules(state.Cleanup, maxManagedIPRules*4); err != nil {
		return err
	}
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return atomicWrite(m.path, data, 0600, -1)
}

func (m ipRuleManager) list(ctx context.Context) ([]map[string]json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result := m.run(ctx, []string{"-j", "-4", "rule", "show"})
	var rules []map[string]json.RawMessage
	if result.ok && json.Unmarshal([]byte(result.stdout), &rules) == nil {
		return rules, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if result.code == "OUTPUT_LIMIT" {
		return nil, fmt.Errorf("IPv4 policy rule listing exceeds output limit")
	}
	// BusyBox ip on OpenWrt does not implement JSON output.
	text := m.run(ctx, []string{"-4", "rule", "show"})
	if !text.ok {
		return nil, fmt.Errorf("read IPv4 policy rules: %s", strings.TrimSpace(text.stderr+text.stdout))
	}
	return parseTextIPRules(text.stdout)
}

func installedIPRule(raw map[string]json.RawMessage) (ipRuleInput, bool) {
	// Additional selectors (fwmark, interfaces, ports, inversion, etc.) belong
	// to other tools and must not be removed by a less specific deletion.
	for key := range raw {
		if key != "priority" && key != "src" && key != "srclen" && key != "dst" && key != "dstlen" && key != "table" && key != "protocol" {
			return ipRuleInput{}, false
		}
	}
	var priority int64
	if json.Unmarshal(raw["priority"], &priority) != nil {
		return ipRuleInput{}, false
	}
	var source, destination, table string
	var sourceLength, destinationLength int64
	if value, ok := raw["src"]; ok && (json.Unmarshal(value, &source) != nil || source == "") {
		return ipRuleInput{}, false
	}
	if value, ok := raw["dst"]; ok && (json.Unmarshal(value, &destination) != nil || destination == "") {
		return ipRuleInput{}, false
	}
	sourceLengthSet := false
	if value, ok := raw["srclen"]; ok {
		if string(value) == "null" || json.Unmarshal(value, &sourceLength) != nil || sourceLength < 0 || sourceLength > 32 {
			return ipRuleInput{}, false
		}
		sourceLengthSet = true
	}
	destinationLengthSet := false
	if value, ok := raw["dstlen"]; ok {
		if string(value) == "null" || json.Unmarshal(value, &destinationLength) != nil || destinationLength < 0 || destinationLength > 32 {
			return ipRuleInput{}, false
		}
		destinationLengthSet = true
	}
	if sourceLengthSet && !matchesPrefixLength(source, sourceLength) ||
		destinationLengthSet && !matchesPrefixLength(destination, destinationLength) {
		return ipRuleInput{}, false
	}
	if json.Unmarshal(raw["table"], &table) != nil {
		table = string(raw["table"])
	}
	if table == "main" {
		table = "254"
	}
	lookup, err := strconv.ParseInt(table, 10, 64)
	if err != nil {
		return ipRuleInput{}, false
	}
	value := map[string]any{"priority": float64(priority), "table": float64(lookup)}
	if source != "" && source != "all" && source != "0.0.0.0/0" {
		if !strings.Contains(source, "/") {
			if sourceLengthSet {
				source += "/" + strconv.FormatInt(sourceLength, 10)
			} else {
				source += "/32"
			}
		}
		value["source"] = source
	}
	if destination != "" && destination != "all" && destination != "0.0.0.0/0" {
		if !strings.Contains(destination, "/") {
			if destinationLengthSet {
				destination += "/" + strconv.FormatInt(destinationLength, 10)
			} else {
				destination += "/32"
			}
		}
		value["destination"] = destination
	}
	// An explicit /0 source is still a valid managed source rule.
	if len(value) == 2 {
		if lookup == 254 {
			value["destination"] = "0.0.0.0/0"
		} else {
			value["source"] = "0.0.0.0/0"
		}
	}
	rule, err := parseIPRule(value)
	return rule, err == nil
}

func matchesPrefixLength(address string, length int64) bool {
	if address == "" || address == "all" {
		return length == 0
	}
	_, suffix, explicit := strings.Cut(address, "/")
	return !explicit || suffix == strconv.FormatInt(length, 10)
}

func (m ipRuleManager) restore(ctx context.Context) error {
	state, err := m.readSaved()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	plan, err := m.plan(ctx, state.Cleanup, state.Rules)
	if err != nil {
		return err
	}
	if err := m.execute(ctx, plan); err != nil {
		return err
	}
	if len(state.Cleanup) > 0 {
		state.Cleanup = nil
		return m.save(state)
	}
	return nil
}

func restoreIPRulesOnStartup(ctx context.Context, nodeID string) <-chan struct{} {
	done := make(chan struct{})
	restore := func() error {
		bounded, cancel := context.WithTimeout(ctx, 60*time.Second)
		defer cancel()
		unlock, err := lockIPRules(bounded)
		if err != nil {
			return err
		}
		defer unlock()
		return newIPRuleManager(nodeID).restore(bounded)
	}
	if err := restore(); err == nil {
		close(done)
		return done
	} else {
		log.Printf("source policy rule recovery pending: %v", err)
	}
	// Keep the Agent reachable while a transient kernel/ip failure is retried.
	go func() {
		defer close(done)
		for sleepContext(ctx, 30*time.Second) {
			if err := restore(); err == nil {
				log.Print("source policy rules recovered")
				return
			} else {
				log.Printf("source policy rule recovery pending: %v", err)
			}
		}
	}()
	return done
}
