import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { auditSemantics, type AuditEntry, type AuditPage, type AuditPageQuery } from "../packages/contracts/src/audit.js";
import { auditSearchLiteral, operationLabel } from "../packages/contracts/src/audit-operations.js";
import { logger } from "./logger.js";
import type { MySqlExecutor } from "./mysql-session.js";
import { AUDIT_RETENTION, auditLimit, auditPage, checkedAuditQuery, type AuditEventRecord } from "./state-contract.js";

interface AuditRow extends RowDataPacket {
  id: string;
  occurred_at: Date;
  request_id: string;
  actor: AuditEntry["actor"];
  method: string;
  path: string;
  status: number;
  outcome: AuditEntry["outcome"];
  remote_address: string | null;
  user_agent: string | null;
  detail: string | null;
}

/** The v2 JSON column also accepts historical scalars and {message} rows. */
function readDetail(raw: unknown): Pick<AuditEntry, "detail" | "action" | "result"> {
  const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (value && typeof value === "object") {
    const message = "message" in value ? value.message : null;
    return { detail: message == null ? null : String(message), ...auditSemantics(value) };
  }
  return { detail: value == null ? null : String(value) };
}

function entry(row: AuditRow): AuditEntry {
  return {
    id: String(row.id), occurredAt: new Date(row.occurred_at).toISOString(),
    requestId: row.request_id, actor: row.actor, method: row.method, path: row.path,
    status: row.status, outcome: row.outcome, remoteAddress: row.remote_address,
    userAgent: row.user_agent, ...readDetail(row.detail),
  };
}

export async function appendAuditEvent(connection: MySqlExecutor, event: AuditEventRecord): Promise<void> {
  const meta = auditSemantics(event);
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO birdbox_audit_events
      (occurred_at, request_id, actor, method, path, status, outcome, remote_address, user_agent, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      new Date(event.occurredAt), event.requestId, event.actor, event.method, event.path, event.status,
      event.outcome, event.remoteAddress, event.userAgent,
      event.detail === null && !Object.keys(meta).length ? null : JSON.stringify({
        message: event.detail, ...meta, ...(meta.stage ? { operation: operationLabel({ ...event, action: meta.action }) } : {}),
      }),
    ],
  );
  // Base the sweep on the durable sequence so restarts don't reset retention.
  const id = BigInt(result.insertId);
  if (id <= AUDIT_RETENTION || id % 100n !== 0n) return;
  try {
    await connection.query(`
      DELETE FROM birdbox_audit_events
      WHERE id < (
        SELECT cutoff FROM (
          SELECT id AS cutoff FROM birdbox_audit_events ORDER BY id DESC LIMIT 1 OFFSET ${AUDIT_RETENTION - 1}
        ) AS retained
      )
    `);
  } catch {
    // The append is already durable. Don't report a failed insert to a caller
    // that might retry it. A later sweep will retry the same retention rule.
    logger.warn("审计事件已保存，清理过期记录失败");
  }
}

async function readEntries(connection: MySqlExecutor, query: AuditPageQuery): Promise<AuditEntry[]> {
  const filters: string[] = [];
  const parameters: Array<string | Date> = [];
  if (query.before) {
    // Comparing BIGINT and a string directly can coerce both to a double.
    filters.push("id < CAST(? AS UNSIGNED)");
    parameters.push(query.before);
  }
  if (query.outcome) {
    filters.push("outcome = ?");
    parameters.push(query.outcome);
  }
  if (query.actor) {
    filters.push("actor = ?");
    parameters.push(query.actor);
  }
  if (query.nodeId) {
    filters.push("JSON_CONTAINS(detail, JSON_QUOTE(?), '$.nodeIds') = 1");
    parameters.push(query.nodeId);
  }
  for (const key of ["objectId", "stage"] as const) {
    if (!query[key]) continue;
    filters.push(`BINARY JSON_UNQUOTE(JSON_EXTRACT(detail, '$.${key}')) = BINARY ?`);
    parameters.push(query[key]);
  }
  if (query.from) {
    filters.push("occurred_at >= ?");
    parameters.push(new Date(query.from));
  }
  if (query.until) {
    filters.push("occurred_at < ?");
    parameters.push(new Date(query.until));
  }
  if (query.search) {
    const literal = `%${auditSearchLiteral(query.search).replace(/[!%_]/g, "!$&")}%`;
    filters.push(`(LOWER(CONCAT_WS(CHAR(10 USING utf8mb4), path, JSON_UNQUOTE(JSON_EXTRACT(detail, '$.operation')),
      JSON_UNQUOTE(JSON_EXTRACT(detail, '$.protocolName')), JSON_UNQUOTE(JSON_EXTRACT(detail, '$.objectId'))))
      COLLATE utf8mb4_bin LIKE ? ESCAPE '!' OR LOWER(request_id) COLLATE utf8mb4_bin LIKE ? ESCAPE '!')`);
    parameters.push(literal, literal);
  }
  const where = filters.length ? "WHERE " + filters.join(" AND ") : "";
  // Both callers enforce a finite integer limit before interpolating it.
  const [rows] = await connection.execute<AuditRow[]>(
    `SELECT CAST(id AS CHAR) AS id, occurred_at, request_id, actor, method, path, status, outcome,
            remote_address, user_agent, detail
       FROM birdbox_audit_events ${where}
       ORDER BY birdbox_audit_events.id DESC LIMIT ${query.limit}`, parameters,
  );
  return rows.map(entry);
}

export async function listAuditEvents(connection: MySqlExecutor, limit: number): Promise<AuditEventRecord[]> {
  const events = await readEntries(connection, { limit: auditLimit(limit) });
  return events.map(({ id, ...event }) => Number.isSafeInteger(Number(id)) ? { ...event, id: Number(id) } : event);
}

export async function listAuditPage(connection: MySqlExecutor, input: AuditPageQuery): Promise<AuditPage> {
  const query = checkedAuditQuery(input);
  const events = await readEntries(connection, { ...query, limit: query.limit + 1 });
  return auditPage(events, query.limit);
}
