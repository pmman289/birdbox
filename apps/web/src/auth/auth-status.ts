import type { AuthStatusResponse } from "@birdbox/contracts/auth";
import { api } from "../shared/api-client";

export async function readAuthStatus(): Promise<AuthStatusResponse> {
  const status = await api<AuthStatusResponse>("/api/auth/status");
  if (typeof status?.configured !== "boolean" || typeof status.authenticated !== "boolean"
    || (status.authenticated && !status.configured)
    || (status.setupTokenRequired !== undefined && typeof status.setupTokenRequired !== "boolean")) {
    throw new Error("登录状态响应不完整，请检查服务和反向代理。");
  }
  return status;
}
