import type { Inventory } from "../packages/contracts/src/inventory.js";
import { isCredentialField, SECRET_PLACEHOLDER } from "../packages/contracts/src/credential-fields.js";
import { fail } from "./errors.js";
import { redactConfig, redactDiagnostic, redactPath } from "./secret-redaction.js";

export { SECRET_PLACEHOLDER };

const CONFIG_KEY = /^(?:config|birdConfig|sessionConfig|generatedConfig|previousConfig|diff|unified)$/;
const DIAGNOSTIC_KEY = /^(?:error|errors|message|detail|stderr|stdout|diagnostic|reason|userAgent|raw|output|diagnostics)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Redact credentials in JSON-shaped API responses. */
export function redactPayload<T>(value: T): T {
  return redactValue(value) as T;
}

function redactValue(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    if (key === "path") return redactPath(value);
    if (CONFIG_KEY.test(key)) return redactConfig(value);
    if (DIAGNOSTIC_KEY.test(key)) return redactDiagnostic(value);
    return isCredentialField(key) && value.length > 0 ? SECRET_PLACEHOLDER : value;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
    childKey,
    redactValue(childValue, childKey),
  ]));
}

/** An OSPF link keeps its identity across Area changes. Virtual links can
 * share a Router ID across both transit Areas and originating nodes. */
function credentialIdentity(item: unknown, collection: string): string | undefined {
  if (!isRecord(item)) return;
  if (item.id !== undefined) {
    return collection === "virtualLinks"
      ? JSON.stringify(["virtualLink", item.nodeId, item.area, item.id])
      : JSON.stringify(["id", item.id]);
  }
  if (item.nodeId !== undefined) return JSON.stringify(["node", item.nodeId]);
}

/** Restore redacted fields from the authoritative record. Partial restoration
 * is used while assembling a candidate from more than one source. */
export function restoreSecretPlaceholders<T>(incoming: T, previous: unknown): T {
  return restoreValue(incoming, previous, "", false) as T;
}

/** Never write a UI placeholder into a new or no-longer-matching record. */
export function resolveSubmittedSecrets<T>(incoming: T, previous: unknown): T {
  return restoreValue(incoming, previous, "", true) as T;
}

function restoreValue(incoming: unknown, previous: unknown, key: string, requireSource: boolean): unknown {
  if (typeof incoming === "string") {
    if (!isCredentialField(key) || incoming !== SECRET_PLACEHOLDER) return incoming;
    if (typeof previous === "string" && previous) return previous;
    if (requireSource) fail(400, "未找到隐藏凭据对应的原配置，请重新输入密码或密钥", "CREDENTIAL_SOURCE_MISSING");
    return incoming;
  }
  if (Array.isArray(incoming)) {
    const oldItems = Array.isArray(previous) ? previous : [];
    const byId = new Map<string, unknown>();
    for (const item of oldItems) {
      const id = credentialIdentity(item, key);
      if (id !== undefined) byId.set(id, item);
    }
    return incoming.map((item, index) => {
      const id = credentialIdentity(item, key);
      const old = id !== undefined ? byId.get(id)
        : credentialIdentity(oldItems[index], key) === undefined ? oldItems[index] : undefined;
      return restoreValue(item, old, "", requireSource);
    });
  }
  if (!isRecord(incoming)) return incoming;
  const oldRecord = isRecord(previous) ? previous : {};
  return Object.fromEntries(Object.entries(incoming).map(([childKey, childValue]) => [
    childKey,
    restoreValue(childValue, oldRecord[childKey], childKey, requireSource),
  ]));
}

export function redactInventory(inventory: Inventory): Inventory {
  return redactPayload(inventory);
}
