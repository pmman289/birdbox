package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
)

const ruleTransactionMethod = "network.ip_rules.transaction"
const ruleTransactionSuffix = ".transaction"

var ruleTransactionID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func validRuleTransactionID(id string) bool { return ruleTransactionID.MatchString(id) }

// Keep this record separate from the v1 startup snapshot. Older binaries can
// still read that file after a downgrade. A rollback always carries the same
// forward request and restores the captured values, not a guessed inverse.
type ruleCheckpoint struct {
	Version      int           `json:"version"`
	NodeID       string        `json:"nodeId"`
	DeploymentID string        `json:"deploymentId"`
	Fingerprint  string        `json:"fingerprint"`
	Phase        string        `json:"phase"` // untouched, prepared, restored
	HadSnapshot  bool          `json:"hadSnapshot"`
	Before       []ipRuleInput `json:"before"`
	Closed       []string      `json:"closed,omitempty"`
}

func ruleFingerprint(remove, desired []ipRuleInput, useSaved bool) string {
	body, _ := json.Marshal([]any{remove, desired, useSaved})
	return fmt.Sprintf("%x", sha256.Sum256(body))
}

func (m ipRuleManager) transactionStorage() ipRuleManager {
	m.path += ruleTransactionSuffix
	return m
}

func (m ipRuleManager) checkpoint() (ruleCheckpoint, error) {
	var value ruleCheckpoint
	storage := m.transactionStorage()
	if err := storage.checkStorage(); err != nil {
		return value, err
	}
	data, err := readBirdFile(storage.path, false)
	if err != nil {
		return value, err
	}
	if json.Unmarshal(data, &value) != nil || value.Version != 1 || value.NodeID != m.nodeID ||
		!validRuleTransactionID(value.DeploymentID) || len(value.Fingerprint) != 64 ||
		(value.Phase != "untouched" && value.Phase != "prepared" && value.Phase != "restored") ||
		(value.Phase == "prepared" && value.Before == nil) || len(value.Closed) > 128 {
		return value, fmt.Errorf("invalid IPv4 rule transaction checkpoint")
	}
	for _, id := range value.Closed {
		if !validRuleTransactionID(id) {
			return value, fmt.Errorf("invalid closed IPv4 rule deployment ID")
		}
	}
	return value, validateSavedIPRules(value.Before, maxManagedIPRules)
}

func (m ipRuleManager) saveCheckpoint(value ruleCheckpoint) error {
	storage := m.transactionStorage()
	if err := storage.checkStorage(); err != nil {
		return err
	}
	if err := validateSavedIPRules(value.Before, maxManagedIPRules); err != nil {
		return err
	}
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return atomicWrite(storage.path, body, 0600, -1)
}

// The caller holds the same gate as startup reconciliation. Publish the
// baseline before either an initial adoption or a kernel mutation. Keep it
// through retries and restart, even if the forward reply was lost.
func (m ipRuleManager) transact(ctx context.Context, id, direction string, remove, desired []ipRuleInput, useSaved bool) error {
	fingerprint := ruleFingerprint(remove, desired, useSaved)
	value, err := m.checkpoint()
	missing := errors.Is(err, os.ErrNotExist)
	if err != nil && !missing {
		return fmt.Errorf("read IP rule transaction: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if slices.Contains(value.Closed, id) {
		if direction == "rollback" {
			return nil
		}
		return fmt.Errorf("superseded IPv4 rule deployment")
	}
	if missing || value.DeploymentID != id {
		// A rollback can arrive before its RPC was dispatched. Close that ID
		// without destroying the current transaction's only usable baseline.
		if !missing && direction == "rollback" {
			value.Closed = closeRuleDeployment(value.Closed, id)
			return m.saveCheckpoint(value)
		}
		closed := value.Closed
		if !missing {
			closed = closeRuleDeployment(closed, value.DeploymentID)
		}
		value = ruleCheckpoint{Version: 1, NodeID: m.nodeID, DeploymentID: id, Fingerprint: fingerprint, Phase: "untouched", Closed: closed}
		if direction == "forward" {
			if err := m.saveCheckpoint(value); err != nil {
				return ipRulesUnchanged{err}
			}
		}
	}
	if value.Fingerprint != fingerprint {
		return fmt.Errorf("IPv4 rule transaction content mismatch")
	}
	if direction == "rollback" {
		return m.rollbackRules(ctx, value, desired)
	}
	if value.Phase == "restored" {
		return ipRulesUnchanged{errors.New("IPv4 rule deployment already rolled back")}
	}
	if value.Phase == "prepared" {
		if err := m.apply(ctx, remove, desired); err != nil {
			// The first attempt may already have changed the kernel. Do not
			// pass through an unchanged result from the second preflight.
			return fmt.Errorf("retry IPv4 rule deployment: %s", err)
		}
		return nil
	}
	return m.reconcile(ctx, remove, desired, func(previous ipRuleState, first bool) error {
		if useSaved && (first || len(previous.Cleanup) > 0) {
			return errors.New("旧库存超过规则上限，节点没有可用的已提交规则快照；请核对节点规则并恢复原快照")
		}
		value.Before = previous.Rules
		value.HadSnapshot = !first
		value.Phase = "prepared"
		return m.saveCheckpoint(value)
	})
}

func closeRuleDeployment(previous []string, id string) []string {
	const retained = 128
	if len(previous) == retained {
		previous = previous[1:]
	}
	return append(previous, id)
}

func (m ipRuleManager) rollbackRules(ctx context.Context, value ruleCheckpoint, desired []ipRuleInput) error {
	switch value.Phase {
	case "restored":
		return nil
	case "prepared":
		if err := m.apply(ctx, desired, value.Before); err != nil {
			return fmt.Errorf("restore IPv4 rule transaction: %s", err)
		}
		if !value.HadSnapshot {
			// The initial match belonged to the operator. Do not take over
			// its persistence just because it matched the proposed rules.
			if err := removePath(m.path); err != nil {
				return err
			}
		}
	}
	value.Phase = "restored"
	return m.saveCheckpoint(value)
}
