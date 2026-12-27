import type { BirdOptions } from "../packages/contracts/src/bird-operations.js";
import type { Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { isBirdControl, isBirdQuery } from "../packages/contracts/src/bird-operations.js";
import type { AgentTaskResult } from "../src/agent-protocol.js";
import { digest } from "../src/bird-deployment-lock.js";
import { configBundle, type NodeConfigBundle } from "../src/config-bundle.js";
import { configBundleForNode } from "../src/inventory-domain.js";

interface DemoObservations {
  details(name: string): string;
  routes(query: Record<string, unknown>): Promise<AgentTaskResult>;
  interfaces: string[];
}

const hello = "0001 BIRD 2.19.2 ready.\n";

/** The demo keeps independent in-memory router state, including stopped
 * services. It never touches BIRD, a host service or the host's journal. */
export class DemoBird {
  #disk: NodeConfigBundle;
  #previous?: NodeConfigBundle;
  #until = 0;
  #boot = true;
  #pid = 348;
  #disabled = new Set<string>();
  running = true;

  constructor(seed: Inventory, node: ManagedNode) {
    this.#disk = configBundleForNode(seed, node);
  }

  get pending() { return this.#until > Date.now(); }

  apply(params: Record<string, unknown>) {
    this.#previous = this.#disk;
    this.#disk = configBundle({ main: params.config, resources: params.resources ?? [] });
    this.#until = 0;
  }

  rollback() {
    if (this.#previous) this.#disk = this.#previous;
  }

  compare(params: Record<string, unknown>) {
    const files = new Map([["main", this.#disk.main], ...this.#disk.resources.map(row => [row.relativePath, row.content] as const)]);
    const rows = params.expected as { name: string; sha256: string }[];
    const lines = [...rows.map(({ name, sha256 }) => {
      const data = files.get(name);
      return data === undefined ? "missing" : digest(data) === sha256 ? "match" : "different";
    }), "included"];
    if (params.bind) lines.push(digest(JSON.stringify(this.#disk)));
    return lines.join("\n");
  }

  protocol(name: string, raw: string) {
    if (!this.#disabled.has(name)) return raw;
    const proto = /^1002-\S+\s+(\S+\s+\S+)/.exec(raw);
    return `1002-${name} ${proto?.[1] ?? "Static ---"} down 12:01 Disabled`;
  }

  async run(node: ManagedNode, params: Record<string, unknown>, runtime: DemoObservations) {
    const { op } = params;
    const a = (params.args ?? {}) as BirdOptions;
    const respond = (stdout: string, ok = true, stderr = "") => ({ nodeId: node.id, taskId: "demo", stdout, ok, stderr });
    const cli = (answer: string) => respond(hello + answer);
    const fail = (message: string) => respond("", false, "Demo · " + message);
    if (!isBirdQuery(op) && !isBirdControl(op)) return fail("不支持该操作");
    if (params.guard && (params.guard as { stamp: string }).stamp !== digest(JSON.stringify(this.#disk))) {
      return fail("磁盘配置已变化，请重新预检");
    }
    if (op === "service-status") return respond([
      "Manager=systemd", "Unit=bird.service", "LoadState=loaded",
      "ActiveState=" + (this.running ? "active" : "inactive"), "MainPID=" + (this.running ? this.#pid : "0"),
      "UnitFileState=" + (this.#boot ? "enabled" : "disabled"), "Result=success",
    ].join("\n"));
    if (op === "logs") {
      const prefix = "bird[" + this.#pid + "]: ";
      const entries = [prefix + "Started", prefix + "Reconfigured", prefix + (this.running ? "Ready" : "Stopped")];
      return respond(entries.slice(-Number(a.lines ?? "100")).map(s => "Demo " + node.id + " " + s).join("\n"));
    }
    if (op === "disk-check") return respond("Demo · 磁盘语法检查为模拟结果");
    if (op === "service-enable" || op === "service-disable") {
      this.#boot = op === "service-enable";
      return respond("");
    }
    if (op === "service-start" || op === "service-stop" || op === "service-restart") {
      if (op === "service-restart" || (!this.running && op === "service-start")) this.#pid++;
      this.running = op !== "service-stop";
      this.#until = 0;
      this.#disabled.clear();
      return respond("");
    }
    if (!this.running) return fail("控制套接字不可用，模拟服务已停止");
    if (op === "status") return cli(`1000-BIRD 2.19.2
1011-Router ID is ${node.routerId}
     Hostname is ${node.id}
     Last reboot on 2026-01-12 08:10:02
     Last reconfiguration on 2026-01-12 18:23:52
0013 Daemon is up and running`);
    if (op === "config-status") {
      const seconds = Math.ceil((this.#until - Date.now()) / 1000);
      return cli("0003-Daemon is up and running" + (seconds > 0 ? `\n0022-Configuration unconfirmed, undo in ${seconds} s` : ""));
    }
    if (op === "config-check") return cli("0020 Configuration OK");
    if (op === "configure" || op === "configure-soft") {
      this.#until = a.timeout ? Date.now() + Number(a.timeout) * 1000 : 0;
      return cli("0003-Reconfigured" + (a.timeout ? "\n0022-Undo scheduled in " + a.timeout + " s" : ""));
    }
    if (op === "configure-confirm" || op === "configure-undo") {
      this.#until = 0;
      return cli(op === "configure-confirm" ? "0018 Configuration confirmed" : "0003 Reconfigured");
    }
    if (op === "graceful-restart" || op === "down") {
      this.running = false;
      return cli(op === "down" ? "0007 Shutdown requested" : "0025 Graceful restart requested");
    }
    const instances = new Map<string, string>();
    for (const match of this.#disk.main.matchAll(/^protocol\s+(\w+)\s+(?:(?:v[23]|ng)\s+)?([\w-]+)\s*\{/gm)) {
      instances.set(match[2]!, match[1]!);
    }
    instances.set("device1", "Device");
    if (a.protocol && !instances.has(a.protocol)) return fail("No such protocol");
    if (op === "details" || op === "protocols") {
      const rows = ["2002-Name Proto Table State Since Info"];
      for (const [name, kind] of instances) {
        if (a.protocol && name !== a.protocol) continue;
        const protocol = this.protocol(name, runtime.details(name));
        const detail = protocol.startsWith("8003") ? `1002-${name} ${kind} --- up 12:00` : protocol;
        rows.push(op === "details" ? detail : detail.split("\n")[0]!);
      }
      return cli(rows.join("\n"));
    }
    if (isBirdControl(op)) {
      if (a.protocol && this.#disabled.has(a.protocol) && (op === "restart" || op.startsWith("reload"))) {
        return cli("0008-" + a.protocol + ": already disabled");
      }
      if (op === "disable") this.#disabled.add(a.protocol!);
      if (op === "enable") this.#disabled.delete(a.protocol!);
      if (op === "mrtdump" || op === "debug") return cli("");
      const code = op === "disable" ? "0009" : op === "enable" ? "0011" : op === "restart" ? "0012" : "0015";
      return cli(`${code}-${a.protocol}: ${op}`);
    }
    if (op === "roa-check") {
      const rows = await runtime.routes({ table: a.table });
      if (!rows.ok || !rows.stdout?.match(/-\d+ AS\d+/)) return fail("该节点未模拟此 ROA 表。");
      // Only the two documentation prefixes present in demo-agent.ts.
      const v6 = rows.stdout.includes("2001:db8::/32");
      const [prefix, bits] = a.target!.split("/");
      const covered = v6 ? /^2001:0?db8:/i.test(prefix!) && Number(bits) >= 32
        : prefix!.startsWith("203.0.113.") && Number(bits) >= 24;
      const valid = a.asn === (v6 ? "64513" : "64512") && Number(bits) <= (v6 ? 48 : 28);
      return cli("0023 (enum 34)" + (!covered ? 0 : valid ? 1 : 2));
    }
    if (op === "routes") {
      if (a.filter || a.predicate || a.channelTable || a.filtered || (a.source && a.view) || (a.view && !/^bgp$/i.test(instances.get(a.peer!) || ""))) {
        return fail("模拟器仅支持基础查询及单个 BGP 实例的表单导出策略，不运行自定义过滤器或维护独立通道表。");
      }
      const table = a.table ?? (a.target?.includes(":") || a.channel === "ipv6" ? "master6" : "master4");
      const route = await runtime.routes({ table, target: a.target, protocolName: a.source || a.peer, direction: a.view });
      if (!route.ok) return route;
      const count = route.stdout?.match(/^\S+\/\d+\s/gm)?.length ?? 0;
      if (a.summary === "count") return cli(`1007-${count} of ${count} routes for ${count} networks`);
      const out = Number(a.page ?? 1) > 1 ? "" : route.stdout || "";
      return respond(hello + out);
    }
    if (op === "symbols") {
      const tables = new Set(["master4", "master6", ...Array.from(this.#disk.main.matchAll(/^(?:ipv[46]|roa[46]) table (\w+);/gm), m => m[1]!)]);
      return cli([...tables].map(name => "1010-" + name + " routing table").join("\n"));
    }
    if (op === "interfaces" || op === "links") return cli(runtime.interfaces.map(name => `1001-${name} up MTU 1500`).join("\n"));
    if (op === "memory") return cli("1018-Routing tables: 8 MB\n     Protocols: 2 MB\n     Total: 10 MB");
    if (op === "bfd") return cli("1020-IP address State Since Interface\n     192.0.2.12 Up 12:00 eth1");
    if (op === "ospf-neighbors") return cli("1013-Router ID Pri State DTime Interface Router IP\n     192.0.2.12 1 Full/PtP 31.5 eth1 10.10.0.12");
    return fail("当前演示未模拟此查询");
  }
}
