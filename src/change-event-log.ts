import type { ChangeEvent } from "../packages/contracts/src/api.js";
import { redactDiagnostic } from "./secret-redaction.js";

const MAX_EVENT_MESSAGE_LENGTH = 8192;
const MAX_EVENTS = 100;
const TRUNCATION_NOTICE = "\n...消息已截断";

export class ChangeEventLog {
  readonly #events: ChangeEvent[] = [];

  add(level: string, message: unknown, nodeId: string | null = null): ChangeEvent {
    const fullMessage = redactDiagnostic(String(message ?? ""));
    const boundedMessage = fullMessage.length > MAX_EVENT_MESSAGE_LENGTH
      ? fullMessage.slice(0, MAX_EVENT_MESSAGE_LENGTH - TRUNCATION_NOTICE.length).replace(/[\uD800-\uDBFF]$/, "") + TRUNCATION_NOTICE
      : fullMessage;
    const entry = { timestamp: new Date().toISOString(), level, message: boundedMessage, nodeId };
    if (this.#events.length === MAX_EVENTS) this.#events.shift();
    this.#events.push({ ...entry });
    return entry;
  }

  list(): ChangeEvent[] {
    // Do not expose the mutable backing array to route handlers or plugins.
    return this.#events.map(entry => ({ ...entry }));
  }
}
