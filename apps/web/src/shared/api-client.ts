import { isReviewRequest, REVIEW_REQUEST_HEADER } from "../../../../packages/contracts/src/review-request.js";
import { AUDIT_OUTCOME_HEADER, PREVIEW_TRIGGER_HEADER } from "../../../../packages/contracts/src/audit.js";
import { dispatchAuthRequired } from "./events";
import { hasWriteReceipt, rotatesCredential } from "./write-receipts";
import type { MutationWaitPresentation } from "./interaction-state";

const API_READ_TIMEOUT_MS = 20_000;
const API_PREVIEW_TIMEOUT_MS = 120_000;
const API_MUTATION_TIMEOUT_MS = 60_000;
const API_DEPLOYMENT_TIMEOUT_MS = 1_810_000;

interface ApiErrorBody {
  ok?: unknown;
  stderr?: unknown;
  error?: unknown;
  code?: unknown;
  deployment?: unknown;
  events?: unknown;
  validation?: { ok?: unknown; stderr?: unknown; stdout?: unknown };
}

function errorReason(body: ApiErrorBody, status: number): string {
  const message = typeof body.error === "string" ? body.error.trim() : "";
  if (status === 422 && body.validation?.ok === false) {
    const diagnostic = [body.validation.stderr, body.validation.stdout].find(
      (text): text is string => typeof text === "string" && text.trim().length > 0,
    )?.trim();
    if (diagnostic) return message && !message.includes(diagnostic) ? message + " · " + diagnostic : diagnostic;
  }
  return message || (body.ok === false && typeof body.stderr === "string" && body.stderr) || `请求失败 (${status})`;
}

export interface ApiRequestOptions extends RequestInit {
  timeoutMs?: number;
  mutationWait?: boolean;
  /** Further bind a deployment to the reviewed scope held by its caller. */
  verifyReceipt?: (data: unknown) => boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly data: unknown;
  readonly requestId: string | null;
  readonly unknownOutcome: boolean;

  get committed(): boolean { return this.code === "DEPLOYMENT_CLEANUP_PENDING"; }

  constructor(
    message: string,
    { status = 0, code = null, data = null, requestId = null, unknownOutcome = false }: {
      requestId?: string | null;
      status?: number;
      code?: string | null;
      data?: unknown;
      unknownOutcome?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.data = data;
    this.requestId = requestId;
    this.unknownOutcome = unknownOutcome;
  }
}

type RequestKind = "read" | "preview" | "write" | "deployment";

function requestKind(path: string, method: string): RequestKind {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "read";
  if (method === "POST" && (path.endsWith("/preview") || path === "/api/defines/irr/resolve"
    || path === "/api/ospf/render" || path === "/api/nodes/test")) return "preview";
  if (method === "PATCH") return "write";
  if (/^\/api\/(?:nodes\/[^/]+\/bird\/(?:config|control)|bird\/history\/(?:restore|label))$/.test(path)) return "deployment";
  if (/^\/api\/(defines|functions|filters|rpki|statics|directs|kernels|pipes|source-policies|ibgp-domains|ospf|sessions)(?:\/|$)/.test(path)) return "deployment";
  if (path === "/api/nodes" || /^\/api\/nodes\/[^/]+(?:\/promote-agent)?$/.test(path)) {
    return method === "POST" && path === "/api/nodes/setup-script" ? "write" : "deployment";
  }
  if (/^\/api\/agent\/nodes\/[^/]+\/upgrade$/.test(path) || path === "/api/agent/upgrades/batch") return "deployment";
  if (/^\/api\/peers\/[^/]+$/.test(path) || /^\/api\/nodes\/[^/]+\/peers$/.test(path)) return "deployment";
  return "write";
}

const timeoutByKind: Record<RequestKind, number> = {
  read: API_READ_TIMEOUT_MS, preview: API_PREVIEW_TIMEOUT_MS,
  write: API_MUTATION_TIMEOUT_MS, deployment: API_DEPLOYMENT_TIMEOUT_MS,
};

function mutationWaitPresentation(pathname: string, method: string, kind: RequestKind): MutationWaitPresentation {
  let title = "正在处理变更";
  if (pathname === "/api/sessions/apply") title = "正在应用会话变更";
  else if (pathname.endsWith("/bird/control")) title = "正在执行 BIRD 操作并回读状态";
  else if (pathname.endsWith("/bird/config")) title = "正在部署节点的 BIRD 配置";
  else if (pathname === "/api/bird/history/restore") title = "正在恢复路由配置";
  else if (pathname === "/api/bird/history/label") title = "正在更新历史版本";
  else if (pathname === "/api/sessions/preview") title = "正在预检会话配置";
  else if (pathname === "/api/defines/irr/resolve") title = "正在展开 IRR AS-SET";
  else if (pathname === "/api/ospf/render") title = "正在生成 OSPF 配置";
  else if (pathname === "/api/ospf/preview") title = "正在预检 OSPF 配置";
  else if (pathname === "/api/ibgp-domains/preview") title = "正在预检 iBGP 配置";
  else if (pathname.endsWith("/preview") && kind === "preview") title = "正在预检配置";
  else if (/^\/api\/sessions\/[^/]+\/control$/.test(pathname)) title = "正在更新会话状态";
  else if (method === "DELETE" && /^\/api\/sessions\//.test(pathname)) title = "正在移除会话";
  else if (pathname === "/api/nodes/test") title = "正在检查节点接入条件";
  else if (/^\/api\/agent\/nodes\/[A-Za-z_][A-Za-z0-9_]*\/upgrade$/.test(pathname)) title = "正在升级 Agent";
  else if (pathname === "/api/agent/upgrades/batch") title = "正在启动 Agent 批量升级";
  else if (pathname === "/api/nodes/setup-script") title = "正在生成节点准备脚本";
  else if (/^\/api\/nodes\/[^/]+\/reinstall-script$/.test(pathname)) title = "正在生成节点安装脚本";
  else if (/^\/api\/peers(?:\/|$)/.test(pathname) || /\/peers$/.test(pathname)) title = method === "DELETE" ? "正在删除 Peer" : "正在保存 Peer";
  else if (/^\/api\/nodes(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除节点" : "正在保存节点";
  else if (/^\/api\/pipes(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除 Pipe" : "正在应用 Pipe 配置";
  else if (/^\/api\/statics(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除 Static" : "正在应用 Static 变更";
  else if (/^\/api\/directs(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除 Direct" : "正在应用 Direct 变更";
  else if (/^\/api\/kernels(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除 Kernel" : "正在应用 Kernel 变更";
  else if (/^\/api\/rpki(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除 RPKI" : "正在应用 RPKI 变更";
  else if (/^\/api\/source-policies(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除源地址出口映射" : "正在应用源地址出口映射";
  else if (/^\/api\/(defines|functions|filters)(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除策略资源" : "正在应用策略资源变更";
  else if (/^\/api\/ibgp-domains(?:\/|$)/.test(pathname)) title = method === "DELETE" ? "正在删除 iBGP 域" : "正在应用 iBGP 域变更";
  else if (/^\/api\/ospf(?:\/[^/]+)?$/.test(pathname)) title = method === "DELETE" ? "正在删除 OSPF 域" : "正在应用 OSPF 配置";
  else if (pathname === "/api/auth/login") title = "正在验证登录";
  else if (pathname === "/api/auth/setup") title = "正在设置管理密码";
  else if (pathname === "/api/auth/password") title = "正在更新管理密码";
  else if (/^\/api\/auth\/sessions(?:\/|$)/.test(pathname)) title = "正在注销登录会话";
  else if (pathname === "/api/auth/logout") title = "正在退出";
  return {
    title,
    detail: kind === "deployment" ? "正在变更，请等待节点返回结果" : "请求正在处理，请稍候",
  };
}

function dispatchMutationStart(requestId: number, presentation: MutationWaitPresentation): void {
  window.dispatchEvent(new CustomEvent("birdbox:mutation-start", { detail: { requestId, presentation } }));
}

function dispatchMutationEnd(requestId: number): void {
  window.dispatchEvent(new CustomEvent("birdbox:mutation-end", { detail: { requestId } }));
}

function dispatchUnknownMutationOutcome(path: string, method: string): void {
  window.dispatchEvent(new CustomEvent("birdbox:unknown-mutation-outcome", { detail: { path, method } }));
}

let requestSequence = 0;

let sessionController = new AbortController();

/** Outstanding responses from an old login must never replace a newer session. */
export function invalidateApiSession(): void {
  const old = sessionController;
  sessionController = new AbortController();
  old.abort();
}

export async function api<Response>(path: string, options: ApiRequestOptions = {}): Promise<Response> {
  const { signal: callerSignal, timeoutMs, headers, mutationWait = true, verifyReceipt, ...fetchOptions } = options;
  const method = String(fetchOptions.method ?? "GET").toUpperCase();
  const pathname = path.split(/[?#]/, 1)[0] ?? path;
  const kind = requestKind(pathname, method);
  const rotatedNode = rotatesCredential(pathname, fetchOptions.body);
  const deployment = kind === "deployment" || rotatedNode !== null;
  const accountWrite = kind !== "read" && pathname.startsWith("/api/auth/");
  const layoutWrite = method === "PATCH" && pathname.endsWith("/layout");
  const taskConfirmation = method === "POST" && pathname.startsWith("/api/source-policy-tasks/");
  const needsReceipt = deployment || accountWrite || taskConfirmation;
  const accountWarning = "暂时无法确认账号变更结果，请核对登录状态和会话后再操作。";
  const taskWarning = "无法确认任务是否已登记，请刷新任务清单核对。";
  const controller = new AbortController();
  const signals = [controller.signal, sessionController.signal];
  if (callerSignal) signals.push(callerSignal);
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();

  const requestId = ++requestSequence;
  const showMutationWait = kind !== "read" && mutationWait;
  if (showMutationWait) dispatchMutationStart(requestId, mutationWaitPresentation(pathname, method, kind));
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs ?? timeoutByKind[kind]);
  try {
    const requestHeaders = new Headers(headers);
    if (kind === "preview" && pathname.endsWith("/preview") && !requestHeaders.has(PREVIEW_TRIGGER_HEADER)) {
      requestHeaders.set(PREVIEW_TRIGGER_HEADER, "manual");
    }
    const reviewId = isReviewRequest(method, pathname)
      ? Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
      : null;
    if (reviewId) requestHeaders.set(REVIEW_REQUEST_HEADER, reviewId);
    if (!requestHeaders.has("content-type")) requestHeaders.set("content-type", "application/json");
    const response = await fetch(path, {
      credentials: "same-origin",
      ...fetchOptions,
      signal,
      headers: requestHeaders,
    });
    signal.throwIfAborted();
    const responseText = await response.text();
    signal.throwIfAborted();
    const id = response.headers?.get("x-request-id");
    const correlation = id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
    const auditFailed = response.headers?.get(AUDIT_OUTCOME_HEADER) === "error";
    if (correlation && (!response.ok || auditFailed) && kind !== "read" && pathname !== "/api/ospf/render") {
      window.dispatchEvent(new CustomEvent("birdbox:operation-failed", { detail: { id: correlation } }));
    }
    let data: unknown;
    try {
      data = JSON.parse(responseText);
      if ((needsReceipt || layoutWrite) && response.ok &&
        (!hasWriteReceipt(path, method, data, rotatedNode, fetchOptions.body) || verifyReceipt?.(data) === false)) {
        throw new Error("Missing write receipt");
      }
    } catch {
      const unknownOutcome = (needsReceipt && (response.ok || response.status >= 500)) || (layoutWrite && response.ok);
      // A gateway may return an HTML 401 for a healthy session. Keep drafts
      // until the controller explicitly reports AUTH_REQUIRED or expires it.
      if (unknownOutcome && deployment) dispatchUnknownMutationOutcome(pathname, method);
      throw new ApiError(taskConfirmation && unknownOutcome ? taskWarning : unknownOutcome
        ? accountWrite ? accountWarning : layoutWrite ? "无法确认布局保存结果，请刷新拓扑核对。"
          : "服务器返回了无效响应，变更可能已经生效，正在自动刷新状态确认结果"
        : `服务器返回了无效响应 (${response.status})`, {
        status: response.status, requestId: correlation, code: "INVALID_RESPONSE", unknownOutcome,
      });
    }
    // Failed checks have no usable ticket. Keep their diagnostics, including
    // old-controller errors, while rejecting any uncorrelated successful review.
    if (reviewId && response.ok && (data as { valid?: unknown } | null)?.valid !== false
        && response.headers?.get(REVIEW_REQUEST_HEADER) !== reviewId) {
      throw new ApiError("无法核对本次预检响应，请重新预检。若问题持续，请检查控制器版本和代理响应头。", {
        status: response.status, requestId: correlation, code: "PREVIEW_REQUEST_MISMATCH",
      });
    }
    if (!response.ok) {
      const errorBody: ApiErrorBody = data && typeof data === "object" && !Array.isArray(data) ? data as ApiErrorBody : {};
      const code = typeof errorBody.code === "string" ? errorBody.code : null;
      const message = errorReason(errorBody, response.status);
      if (response.status === 401 && code === "AUTH_REQUIRED") dispatchAuthRequired();
      // A gateway can synthesize a JSON error even after the controller has
      // committed. A proxy code or ok:false is not a controller receipt.
      // Older controllers can send a report, events, or an explicit busy state.
      const gateway = [502, 503, 504].includes(response.status) || response.status >= 520;
      const controllerError = (auditFailed && !!correlation) || Array.isArray(errorBody.events)
        || (typeof errorBody.deployment === "object" && errorBody.deployment !== null
          && "applied" in errorBody.deployment && typeof errorBody.deployment.applied === "boolean")
        || code === "TASK_BUSY" || code === "DEPLOYMENT_CLEANUP_PENDING" || code === "DEPLOYMENT_RECOVERY_PENDING";
      const unknownOutcome = code === "COMMIT_OUTCOME_UNKNOWN" || code === "AUTH_COMMIT_OUTCOME_UNKNOWN"
        || (needsReceipt && gateway && !controllerError);
      if (unknownOutcome && deployment) dispatchUnknownMutationOutcome(pathname, method);
      if (code === "DEPLOYMENT_CLEANUP_PENDING") {
        window.dispatchEvent(new CustomEvent("birdbox:deployment-committed", { detail: { path: pathname, method } }));
      }
      throw new ApiError(taskConfirmation && unknownOutcome ? taskWarning : accountWrite && unknownOutcome ? accountWarning : message, {
        status: response.status, code, data, unknownOutcome, requestId: correlation,
      });
    }
    return data as Response;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (controller.signal.aborted && signal.reason === controller.signal.reason) {
      if (deployment) dispatchUnknownMutationOutcome(pathname, method);
      throw new ApiError(deployment ? "请求超时，服务端可能仍在处理，正在自动刷新状态确认结果" : taskConfirmation ? taskWarning : accountWrite ? accountWarning : "请求超时，请重试", {
        code: "REQUEST_TIMEOUT", unknownOutcome: needsReceipt,
      });
    }
    signal.throwIfAborted();
    if (error instanceof TypeError) {
      if (deployment) dispatchUnknownMutationOutcome(pathname, method);
      throw new ApiError(
        deployment ? "连接中断，变更可能已经生效，正在自动刷新状态确认结果" : taskConfirmation ? taskWarning : accountWrite ? accountWarning : "无法连接服务器",
        { code: "NETWORK_ERROR", unknownOutcome: needsReceipt },
      );
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
    if (showMutationWait) dispatchMutationEnd(requestId);
  }
}
