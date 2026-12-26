import { createHash } from "node:crypto";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { codedError } from "./errors.js";
import path from "node:path";

export const AGENT_ARCHITECTURES = new Set(["amd64", "arm64", "arm", "armv6", "armv5", "mips", "mipsle", "mips64", "mips64le", "riscv64"]);

const ALIASES: Record<string, string> = {
  x64: "amd64", x86_64: "amd64", amd64: "amd64", aarch64: "arm64", arm64: "arm64",
  armv7l: "arm", armv7: "arm", arm: "arm", armv6l: "armv6", armv6: "armv6", armv5l: "armv5", armv5: "armv5",
  mips: "mips", mipsel: "mipsle", mipsle: "mipsle", mips64: "mips64", mips64el: "mips64le", mips64le: "mips64le", riscv64: "riscv64",
};

export function normalizeAgentArch(value: unknown): string | null {
  const key = String(value ?? "").trim().toLowerCase();
  return Object.hasOwn(ALIASES, key) ? ALIASES[key]! : null;
}

export function agentBinaryFile(base: string, arch: string): string {
  if (!AGENT_ARCHITECTURES.has(arch)) throw codedError(409, "AGENT_ARCH_UNSUPPORTED", "Agent 架构不受支持");
  // Older deployments can point at an explicit filename with an extension.
  const directory = path.extname(base) ? path.dirname(base) : base;
  return path.join(directory, `birdbox-agent-${arch}`);
}

// Match the ceiling enforced by the Linux upgrade client.
const maximumBytes = 128n * 1024n * 1024n;
const digestCache = new Map<string, { stamp: string; pending: Promise<string> }>();

function fingerprint(stat: BigIntStats): string {
  if (!stat.isFile() || stat.size < 1n || stat.size > maximumBytes) {
    throw codedError(503, "AGENT_RELEASE_INVALID", "Agent 发布文件不合法或大小超出限制");
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export async function openAgentRelease(file: string): Promise<{ handle: FileHandle; size: number; stamp: string }> {
  // Avoid blocking a worker thread if a named pipe has replaced the file.
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    return { handle, size: Number(stat.size), stamp: fingerprint(stat) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function changed(): never {
  throw codedError(503, "AGENT_RELEASE_CHANGED", "Agent 发布包已变更，请重新检查版本");
}

async function releaseDigest(file: string, expectedStamp: string): Promise<string> {
  const { handle, size, stamp } = await openAgentRelease(file);
  try {
    if (stamp !== expectedStamp) changed();
    const digest = createHash("sha256");
    // Read exactly the observed size with a single bounded scratch buffer.
    const buffer = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) changed();
      digest.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (fingerprint(await handle.stat({ bigint: true })) !== stamp ||
        fingerprint(await fs.stat(file, { bigint: true })) !== stamp) changed();
    return digest.digest("hex");
  } finally {
    await handle.close();
  }
}

export async function agentBinaryDigest(file: string): Promise<string> {
  const stamp = fingerprint(await fs.stat(file, { bigint: true }));
  const cached = digestCache.get(file);
  if (cached?.stamp === stamp) return cached.pending;
  const pending = releaseDigest(file, stamp);
  if (!cached && digestCache.size >= 32) digestCache.delete(digestCache.keys().next().value!);
  digestCache.set(file, { stamp, pending });
  try {
    return await pending;
  } catch (error) {
    if (digestCache.get(file)?.pending === pending) digestCache.delete(file);
    throw error;
  }
}

export async function buildAgentUpgradeParams(options: { architecture: unknown; publicUrl: string; binaryBase: string; version: string }): Promise<Record<string, unknown>> {
  const arch = normalizeAgentArch(options.architecture);
  if (!arch) {
    const error = Object.assign(new Error(`Agent 上报的架构 ${String(options.architecture)} 不受支持，拒绝下发升级`), { status: 409, code: "AGENT_ARCH_UNSUPPORTED" });
    throw error;
  }
  const sha256 = await agentBinaryDigest(agentBinaryFile(options.binaryBase, arch)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw codedError(503, "AGENT_RELEASE_MISSING", "当前架构的 Agent 发布包尚未就绪");
    }
    throw error;
  });
  return {
    url: `${options.publicUrl.replace(/\/$/, "")}/api/agent/releases/latest/download?arch=${encodeURIComponent(arch)}`,
    sha256,
    targetPath: "/usr/local/bin/birdbox-agent",
    service: "birdbox-agent",
    version: options.version,
  };
}
