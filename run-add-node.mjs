// Local acceptance helper. Use only with an existing administrator and trusted
// SSH aliases. See docs/development.md for inputs and partial-failure handling.
import { spawn } from "node:child_process";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:3503";
const password = process.env.BIRDBOX_ADD_NODE_PASSWORD;
delete process.env.BIRDBOX_ADD_NODE_PASSWORD; // Never pass the login secret to Chromium or SSH.

function targets() {
  let rows;
  try {
    rows = JSON.parse(process.env.BIRDBOX_ADD_NODE_TARGETS ?? "[]");
  } catch {
    throw new Error("BIRDBOX_ADD_NODE_TARGETS 必须是包含 SSH 别名和 Router ID 的 JSON 数组");
  }
  const hosts = new Set();
  const ids = new Set();
  if (!Array.isArray(rows) || !rows.length) throw new Error("请显式设置 BIRDBOX_ADD_NODE_TARGETS");
  for (const row of rows) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      typeof row[0] !== "string" ||
      !/^[a-z0-9_][a-z0-9_.-]{0,79}$/i.test(row[0]) ||
      !isIPv4(row[1])
    ) {
      throw new Error("节点格式应为 [SSH 别名, IPv4 Router ID]");
    }
    const host = row[0].toLowerCase();
    if (hosts.has(host) || ids.has(row[1])) throw new Error("SSH 别名或 Router ID 重复");
    hosts.add(host);
    ids.add(row[1]);
  }
  return rows;
}

function install(host, script) {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-T", "-oBatchMode=yes", "-oConnectTimeout=15", host, "sh", "-s"], {
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 300_000,
    });
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error("SSH installation failed"))));
    child.stdin.end(script);
  });
}

async function submit(page, button, path) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === origin + path && r.request().method() === "POST", { timeout: 180_000 }),
    page.locator(button).click(),
  ]);
  if (!response.ok()) throw new Error("unexpected response");
  return response.json();
}

async function waitForAgent(page, id) {
  const end = Date.now() + 60_000;
  do {
    const response = await page.request.get(origin + "/api/agent/status", { timeout: 5000, maxRedirects: 0 });
    if (!response.ok()) throw new Error("Agent status unavailable");
    const { agents } = await response.json();
    if (agents.some((agent) => agent.nodeId === id && agent.connected)) return;
    await delay(1000);
  } while (Date.now() < end);
  throw new Error("Agent registration timed out");
}

async function main(nodes) {
  const browser = await chromium.launch({ headless: true });
  let page;
  let phase = "登录本地主控";
  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await page.goto(origin);
    await page
      .locator("#authTitle")
      .filter({ hasText: /^登录 Birdbox$/ })
      .waitFor();
    await page.locator("#authPassword").fill(password);
    await submit(page, "#authSubmitButton", "/api/auth/login");
    await page.locator("#resourceWorkspaceTab").click();

    for (const [host, routerId] of nodes) {
      phase = `${host} 生成接入脚本`;
      await page.locator("#resource-nodes .primary-button").click();
      await page.locator("#nodeEditorName").fill(host);
      await page.locator("#nodeEditorRouterId").fill(routerId);
      await page.locator("#nodeEditorIgpAddress").fill(routerId);
      const { nodeId, script } = await submit(page, "#generateNodeSetupButton", "/api/nodes/setup-script");
      if (!nodeId || !script?.startsWith("#!/bin/sh")) throw new Error("missing setup script");
      phase = `${host} 安装 Agent`;
      await install(host, script);
      phase = `${host} 等待 Agent 注册`;
      await waitForAgent(page, nodeId);
      phase = `${host} 接入预检`;
      await submit(page, "#testNodeConnectionButton", "/api/nodes/test");
      phase = `${host} 保存并核对节点`;
      const { node } = await submit(page, "#saveNodeButton", "/api/nodes");
      if (node?.id !== nodeId) throw new Error("unexpected node");
      await page.locator("#nodeDialog").waitFor({ state: "hidden" });
      console.log(`${host} 已接入`);
    }
  } catch {
    // Browser diagnostics and remote output may include one-time credentials.
    console.error(`${phase}失败。已停止后续操作，请核对节点与主控状态后再重试。`);
    process.exitCode = 1;
  } finally {
    await page?.request.post(origin + "/api/auth/logout", { timeout: 5000, maxRedirects: 0 }).catch(() => {});
    await browser.close();
  }
}

if (!password) throw new Error("请设置 BIRDBOX_ADD_NODE_PASSWORD");
const nodes = targets();
delete process.env.BIRDBOX_ADD_NODE_TARGETS;
await main(nodes);
