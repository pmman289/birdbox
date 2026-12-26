import { execFile } from "node:child_process";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { configureManagedSsh } from "./node-executor.js";
import type { InventoryStore } from "./store.js";

type RunKeygen = (args: readonly string[]) => Promise<string>;

interface ControllerSshOptions {
  store: InventoryStore;
  sshDirectory: string;
  identityFile: string;
  knownHostsFile: string;
  runKeygen?: RunKeygen;
}

const execFileAsync = promisify(execFile);
const runKeygen: RunKeygen = async args => {
  const result = await execFileAsync("ssh-keygen", args, {
    timeout: 15_000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, LC_ALL: "C", SSH_ASKPASS_REQUIRE: "never" },
  });
  return result.stdout;
};

async function fileStat(file: string): Promise<Stats | null> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function assertOwner(stat: Stats, label: string) {
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`${label} 必须属于 Birdbox 运行用户`);
  }
}

function assertRegularFile(stat: Stats | null, label: string): asserts stat is Stats {
  if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error(`${label} 必须是普通文件且不能是符号链接`);
  if (stat.nlink !== 1) throw new Error(`${label} 不能与其他文件共享硬链接`);
  assertOwner(stat, label);
}

function publicKeyIdentity(value: string): string {
  const key = value.trim().match(/^(ssh-ed25519)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n\0]*)?$/);
  if (!key) throw new Error("Birdbox 控制器 SSH 公钥格式不合法");
  return `${key[1]} ${key[2]}`;
}

/** A pending move can refer to two hosts for the same node. Verify both
 * before allowing replay, even when several node IDs share a single host. */
function managedTargets(nodes: ManagedNode[]): Map<string, string> {
  const targets = new Map<string, string>();
  for (const node of nodes) {
    if (node.transport !== "ssh" || node.sshIdentity !== "managed") continue;
    const host = node.sshHost?.split("@").at(-1);
    if (!host || !node.sshPort) throw new Error(`受管节点 ${node.name} 缺少 SSH 目标`);
    const target = node.sshPort === 22 ? host : `[${host}]:${node.sshPort}`;
    targets.set(target, node.name);
  }
  return targets;
}

export class ControllerSshIdentity {
  readonly #keygen: RunKeygen;
  #publicKey = "";

  constructor(private readonly options: ControllerSshOptions) {
    this.#keygen = options.runKeygen ?? runKeygen;
  }

  get publicKey(): string {
    if (!this.#publicKey) throw new Error("Birdbox 控制器 SSH 身份尚未初始化");
    return this.#publicKey;
  }

  async initialize(additionalNodes: ManagedNode[] = []): Promise<void> {
    this.#publicKey = "";
    const { store, identityFile, knownHostsFile } = this.options;
    const inventory = await store.read();
    const targets = managedTargets([...inventory.nodes, ...additionalNodes]);
    const names = [identityFile, identityFile + ".pub", knownHostsFile].map(file => path.resolve(file));
    if (new Set(names).size !== names.length) throw new Error("SSH 密钥和 known_hosts 必须使用不同路径");
    for (const directory of new Set(names.map(file => path.dirname(file)))) await this.#ensureSecureDirectory(directory);
    const publicKey = await this.#identity(targets.size > 0);
    await this.#verifyKnownHosts(targets);
    configureManagedSsh({ identityFile, knownHostsFile });
    this.#publicKey = publicKey;
  }

  async #identity(required: boolean): Promise<string> {
    const { identityFile } = this.options;
    const publicPath = identityFile + ".pub";
    const publicStat = await fileStat(publicPath);
    if (publicStat) assertRegularFile(publicStat, "Birdbox 控制器 SSH 公钥");
    const privateStat = await fileStat(identityFile);
    let derived: string;
    if (!privateStat) {
      if (required || publicStat) throw new Error("已有受管节点或公钥，但 Birdbox 控制器 SSH 私钥缺失，拒绝静默轮换身份");
      derived = await this.#generate(identityFile);
    } else {
      assertRegularFile(privateStat, "Birdbox 控制器 SSH 私钥");
      await fs.chmod(identityFile, 0o600);
      derived = await this.#derive(identityFile);
    }
    const publicKey = derived + " birdbox-controller";
    if (!publicStat) {
      await fs.writeFile(publicPath, publicKey + "\n", { mode: 0o644, flag: "wx" });
    } else {
      if (publicStat.size > 16_384 || publicKeyIdentity(await fs.readFile(publicPath, "utf8")) !== derived) {
        throw new Error("Birdbox 控制器 SSH 公私钥不匹配");
      }
    }
    await fs.chmod(publicPath, 0o644);
    return publicKey;
  }

  async #derive(file: string): Promise<string> {
    try {
      return publicKeyIdentity(await this.#keygen(["-y", "-P", "", "-f", file]));
    } catch {
      throw new Error("无法读取 Birdbox 控制器 SSH 身份，请检查 ssh-keygen、私钥格式和文件权限");
    }
  }

  async #generate(file: string): Promise<string> {
    // Keep incomplete key pairs out of the live paths. link is atomic and
    // refuses to replace an identity created by another initializer.
    const staging = await fs.mkdtemp(path.join(path.dirname(file), ".birdbox-key-"));
    const temporary = path.join(staging, "identity");
    try {
      await this.#keygen(["-q", "-t", "ed25519", "-N", "", "-C", "birdbox-controller", "-f", temporary]);
      assertRegularFile(await fileStat(temporary), "新 SSH 私钥");
      await fs.chmod(temporary, 0o600);
      const derived = await this.#derive(temporary);
      await fs.link(temporary, file);
      return derived;
    } catch {
      throw new Error("无法创建 Birdbox 控制器 SSH 身份，请检查 ssh-keygen 和密钥目录");
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  async #verifyKnownHosts(targets: Map<string, string>): Promise<void> {
    const { knownHostsFile } = this.options;
    const stat = await fileStat(knownHostsFile);
    if (!stat) {
      if (targets.size) throw new Error("已有受管节点，但 SSH known_hosts 缺失，拒绝丢失主机身份绑定");
      await fs.writeFile(knownHostsFile, "", { mode: 0o600, flag: "wx" });
    } else {
      assertRegularFile(stat, "SSH known_hosts");
      if (targets.size && !stat.size) throw new Error("已有受管节点，但 SSH known_hosts 为空，拒绝重新信任主机身份");
    }
    await fs.chmod(knownHostsFile, 0o600);
    for (const [target, name] of targets) {
      try {
        const records = await this.#keygen(["-F", target, "-f", knownHostsFile]);
        if (!records.split(/\r?\n/).some(line => line.trim() && !line.trimStart().startsWith("#"))) throw new Error();
      } catch {
        throw new Error(`SSH known_hosts 缺少已有受管节点 ${name} 的主机身份，拒绝重新信任`);
      }
    }
  }

  async #ensureSecureDirectory(directory: string): Promise<void> {
    const existing = await fileStat(directory);
    if (!existing) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${directory} 必须是目录且不能是符号链接`);
    if (!existing || directory === path.resolve(this.options.sshDirectory)) {
      assertOwner(stat, directory);
      await fs.chmod(directory, 0o700);
    }
  }
}
