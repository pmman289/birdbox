type Fields = Record<string, unknown>;

function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Only credential replacement changes the current Agent's access.
 * Generating an ordinary setup script remains a short request. */
export function rotatesCredential(path: string, body?: BodyInit | null): string | null {
  if (path !== "/api/nodes/setup-script" || typeof body !== "string") return null;
  const request: unknown = JSON.parse(body);
  if (!object(request) || request.rotateCredential !== true) return null;
  return text(request.id) ? request.id : "";
}

function accountReceipt(path: string, data: Fields): boolean {
  if (data.ok !== true) return false;
  if (path === "/api/auth/logout") return true;
  if (path === "/api/auth/sessions") {
    return typeof data.revoked === "number" && Number.isSafeInteger(data.revoked) && data.revoked >= 0;
  }
  if (path.startsWith("/api/auth/sessions/")) return typeof data.current === "boolean";
  return data.configured === true && data.authenticated === true;
}

export function hasWriteReceipt(
  path: string, method: string, data: unknown, rotatedNode: string | null,
): boolean {
  if (!object(data) || Object.keys(data).length === 0) return false;
  if (path.startsWith("/api/auth/")) return accountReceipt(path, data);
  if (rotatedNode !== null) {
    return text(data.script) && text(data.nodeId) && data.nodeId === rotatedNode && typeof data.includeLine === "string";
  }
  if (/^\/api\/(?:nodes\/[^/]+\/peers|peers\/[^/]+)$/.test(path)) {
    if (method === "DELETE") return data.ok === true || (object(data.inventory) && Array.isArray(data.inventory.peers));
    return object(data.peer) && text(data.peer.id);
  }
  return true;
}
