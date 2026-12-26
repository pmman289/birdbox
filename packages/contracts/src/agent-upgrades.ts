import type { AgentBatchUpgradeItem, AgentBatchUpgradeJob, AgentUpgradeResponse } from "./api.js";

export const MAX_BATCH_AGENTS = 100;
export const REGISTRATION_WAIT_MS = 90_000;
export const DOWNLOAD_WAIT_MS = 600_000;

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= max;
const id = (value: unknown): value is string => text(value, 128) && /^[\w-]+$/.test(value);
const date = (value: unknown): value is string => text(value, 40) && Number.isFinite(Date.parse(value));

/** The Agent's stdout and echoed parameters do not attest a running version. */
export function replacementReceipt(value: unknown, nodeId: string, version?: string): value is AgentUpgradeResponse {
  return record(value) && value.nodeId === nodeId && id(value.taskId) && value.stage === "replaced"
    && value.ok === true && text(value.targetVersion, 80) && (!version || value.targetVersion === version)
    && typeof value.stdout === "string" && typeof value.stderr === "string"
    && (value.result === undefined || (record(value.result)
      && (value.result.version === undefined || value.result.version === value.targetVersion)));
}

export function upgradeItem(value: unknown): value is AgentBatchUpgradeItem {
  if (!record(value) || !id(value.nodeId) || !text(value.targetVersion, 80)) return false;
  const { startedAt, finishedAt, error, runningVersion, result, verifyUntil, nodeId, targetVersion } = value;
  const installed = replacementReceipt(result, nodeId, targetVersion);
  if (result !== undefined && !installed && (!record(result) || result.nodeId !== nodeId || result.ok !== false
    || result.stage !== "failed" || result.targetVersion !== targetVersion)) return false;
  if (value.status !== "verifying" && verifyUntil !== null) return false;
  if (runningVersion !== null && !text(runningVersion, 80)) return false;
  const clean = error === null && runningVersion === null;
  switch (value.status) {
    case "pending": return clean && startedAt === null && finishedAt === null && !result;
    case "running": return clean && date(startedAt) && finishedAt === null && !result;
    case "verifying": return clean && date(startedAt) && finishedAt === null && installed && date(verifyUntil);
    case "success": return error === null && date(startedAt) && date(finishedAt) && installed && runningVersion === targetVersion;
    case "failed": return date(startedAt) && date(finishedAt) && text(error, 4096)
      && (installed ? !!runningVersion && runningVersion !== targetVersion : !runningVersion);
    case "skipped": return startedAt === null && date(finishedAt) && text(error, 4096) && !result && !runningVersion;
    case "unconfirmed": return date(startedAt) && date(finishedAt) && text(error, 4096) && !runningVersion;
    default: return false;
  }
}

/** The same constraints apply to a submitted job, GET progress and restart
 * recovery. A completed job cannot contain work still waiting for a result. */
export function upgradeJob(value: unknown, expected?: readonly string[]): value is AgentBatchUpgradeJob {
  if (!record(value) || !id(value.id) || !text(value.targetVersion, 80) || !date(value.createdAt)
    || !date(value.startedAt) || !Array.isArray(value.items) || !value.items.length || value.items.length > MAX_BATCH_AGENTS) return false;
  const ids = new Set<string>();
  const receipts = new Set<string>();
  let active: string | null = null;
  let pending = false;
  for (const item of value.items) {
    if (!upgradeItem(item) || ids.has(item.nodeId) || item.targetVersion !== value.targetVersion) return false;
    ids.add(item.nodeId);
    if (item.result?.taskId) {
      if (receipts.has(item.result.taskId)) return false;
      receipts.add(item.result.taskId);
    }
    if (item.status === "pending") pending = true;
    if (item.status === "running" || item.status === "verifying") {
      if (active) return false;
      active = item.nodeId;
    }
  }
  if (expected && (expected.length !== ids.size || !expected.every(key => ids.delete(key)))) return false;
  if (value.status === "running") return active !== null && active === value.currentNodeId && value.finishedAt === null;
  return value.status === "completed" && active === null && !pending && value.currentNodeId === null && date(value.finishedAt);
}
