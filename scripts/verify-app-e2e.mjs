/**
 * 应用内真实端到端联调（无人值 automation）：
 *  启动真实 Electron 应用 -> 启动会话 -> 注入真实合成语音 -> 验证：
 *    1. WebSocket 真实连上（session.created）
 *    2. 音频真的上行（服务端回 speech_started/stopped）
 *    3. 状态机真的走到 listening -> thinking -> speaking
 *    4. 模型真的回了音频（下行 PCM 到达渲染进程）
 *    5. 打断真的生效
 *
 * 说明：声音用"注入合成 PCM"代替真人说话（无法自动说话），
 * 其余全部走应用真实代码路径。
 */
import { _electron as electron } from "playwright-core";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

// R-49：不要硬编码开发者本机路径（原为 "C:/开发任务/Jarvis"），否则在他人机器 / CI
// 上必然失败。改为由脚本自身位置推导仓库根，任何检出位置都成立。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const packagedPath = process.argv[2] && process.argv[2] !== "--live" ? path.resolve(process.argv[2]) : undefined;
const live = process.argv.includes("--live");
if (live && !process.env.STEPFUN_API_KEY) throw new Error("实时语音联调需要设置 STEPFUN_API_KEY");
const profile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-e2e-")));
const env = { ...process.env, APPDATA: profile, USERPROFILE: profile };
if (!live) delete env.STEPFUN_API_KEY;
delete env.GH_TOKEN;
delete env.GITHUB_TOKEN;

let pass = 0, fail = 0;
const ok = (c, label, extra = "") => {
  if (c) { pass++; console.log(`  ✓ ${label}${extra ? " | " + extra : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${extra ? " | " + extra : ""}`); }
};

console.log("启动 Electron 应用（真实代码路径）...");
let app;
try {
app = await electron.launch({
  executablePath: packagedPath,
  cwd: ROOT,
  args: [...(packagedPath ? [] : [ROOT]), `--user-data-dir=${profile}`, "--disable-gpu"],
  env,
  timeout: 35_000,
});

// 1) 主进程就绪
const mainLogs = [];
await app.process().stdout?.on("data", (d) => mainLogs.push(d.toString()));
await app.process().stderr?.on("data", (d) => mainLogs.push(d.toString()));

// 等窗口
let orbPage = null, panelPage = null;
for (let i = 0; i < 40; i++) {
  const pages = app.windows();
  for (const p of pages) {
    const u = p.url();
    if (u.startsWith("app://orb/orb.html")) orbPage = p;
    if (u === "app://panel/panel.html") panelPage = p;
  }
  if (orbPage && panelPage) break;
  await new Promise((r) => setTimeout(r, 500));
}
ok(Boolean(orbPage), "球体窗口已加载", orbPage?.url() || "未找到");
ok(Boolean(panelPage), "聊天面板窗口已加载", panelPage?.url() || "未找到");

assert.ok(panelPage && orbPage, "两个应用窗口均应创建");
await panelPage.waitForLoadState("domcontentloaded");
assert.equal(await panelPage.evaluate(() => typeof window.jarvis?.getConfig), "function");

await panelPage.evaluate(async () => {
  document.getElementById("rtPreset").value = "plan";
  await document.getElementById("btnSaveRtPreset").onclick();
});
const savedPreset = await panelPage.evaluate(async () => {
  const { realtimeBaseUrl, realtimeModel } = await window.jarvis.getConfig();
  return { realtimeBaseUrl, realtimeModel };
});
assert.deepEqual(savedPreset, {
  realtimeBaseUrl: "wss://api.stepfun.com/step_plan/v1/realtime",
  realtimeModel: "stepaudio-2.5-realtime",
});
console.log("通过：Step Plan 预设同时更新实时接口和模型");

const mcp = await app.evaluate(async ({ app }, profile) => {
  const req = process.getBuiltinModule("node:module").createRequire(app.getAppPath() + "/package.json");
  const fs = req("node:fs");
  const path = req("node:path");
  const underProfile = path.relative(profile, app.getPath("userData"));
  if (underProfile.startsWith("..") || path.isAbsolute(underProfile)) throw new Error("测试必须使用临时配置目录");
  const { configManager } = req("./dist/main/config.js");
  const { mcpClient } = req("./dist/main/mcp.js");
  const probe = path.join(profile, "probe.txt");
  fs.writeFileSync(probe, "jarvis-packaged-probe");
  configManager.set({ allowedDirectories: [profile], mcpEnabled: true });
  const started = await mcpClient.start();
  if (!started.ok) return started;
  try {
    const tools = mcpClient.getTools().map(tool => tool.name);
    const read = await mcpClient.callTool("read_file", { path: probe });
    configManager.set({ allowedDirectories: [] });
    await mcpClient.reconfigure();
    const closed = !mcpClient.isReady() && (await mcpClient.callTool("read_file", { path: probe })).ok === false;
    return { ok: read.ok && read.output.includes("jarvis-packaged-probe") && closed && tools.includes("read_file"), reason: read.output, toolCount: tools.length };
  } finally {
    mcpClient.stop();
  }
}, profile);
assert.ok(mcp.ok, JSON.stringify(mcp));
console.log(`通过：应用窗口、preload、内置 MCP 握手和读取、清空目录后停用（${mcp.toolCount} 项 MCP 工具）`);

await app.evaluate(async ({ app }) => {
  const req = process.getBuiltinModule("node:module").createRequire(app.getAppPath() + "/package.json");
  const assert = req("node:assert/strict");
  const fs = req("node:fs");
  const read = name => req("./dist/main/" + name);
  const { configManager } = read("config");
  const { taskArtifacts } = read("task-artifacts");
  const { taskRunner } = read("task-runner");
  const { taskStore } = read("task-store");
  const { visionManager } = read("vision");
  const { desktopDriver } = read("desktop-driver");
  const { desktopController } = read("desktop-control");
  const { orchestrator } = read("orchestrator");
  const { realtimeClient } = read("realtime");
  const { safetyManager } = read("safety");
  const emergency = read("emergency-stop");

  const fixture = "jarvis-e2e-synthetic-value";
  process.env.STEPFUN_API_KEY = fixture;
  try {
    configManager.set({ voice: configManager.get().voice });
    assert.equal(configManager.get().apiKey, fixture);
    assert.ok(!fs.readFileSync(configManager.getConfigPath(), "utf8").includes(fixture));
  } finally {
    delete process.env.STEPFUN_API_KEY;
  }
  configManager.set({ apiKey: fixture });
  const stored = fs.readFileSync(configManager.getConfigPath(), "utf8");
  assert.ok(JSON.parse(stored).protectedSecrets && !stored.includes(fixture));
  configManager.finishInitialization();
  configManager.set({ apiKey: "" });
  assert.equal(configManager.get().apiKey, "");

  const data = [{ url: "https://example.org/", title: "fixture" }];
  taskArtifacts.saveJson("fixture", "search.json", "fixture", data);
  assert.deepEqual(taskArtifacts.readJson("fixture", "search.json"), data);

  const findWindow = desktopDriver.findWindow;
  desktopDriver.findWindow = async () => null;
  const task = taskRunner.createTask({ kind: "wechat_draft", goal: "fixture", params: { contact: "fixture", text: "fixture" } });
  try {
    for (let i = 0; i < 30 && !task.confirm; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(task.confirm);
    assert.equal(taskStore.loadAll().find(t => t.taskId === task.taskId).steps[0].status, "done");
    assert.equal(taskRunner.resume(task.taskId).ok, false);
    assert.equal(taskRunner.respondConfirm(task.taskId, task.confirm.requestId, true).ok, true);
    for (let i = 0; i < 30 && task.status !== "succeeded"; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(task.status, "succeeded");
  } finally {
    desktopDriver.findWindow = findWindow;
  }

  const foregroundWindow = desktopDriver.foregroundWindow;
  const typeText = desktopController.typeText;
  const pressKeys = desktopController.pressKeys;
  desktopDriver.foregroundWindow = async () => ({ hwnd: 1, title: "fixture", processName: "fixture" });
  desktopController.typeText = async () => ({ ok: false, output: "blocked" });
  desktopController.pressKeys = async () => { throw new Error("blocked text must never submit"); };
  try {
    assert.equal((await orchestrator.runBuiltinTool("type_text", { text: fixture, submit: true })).ok, false);
  } finally {
    Object.assign(desktopController, { typeText, pressKeys });
    desktopDriver.foregroundWindow = foregroundWindow;
  }

  safetyManager.auditToolCall("fixture", { text: fixture }, "success", 0, fixture);
  assert.ok(!fs.readFileSync(safetyManager.getAuditPath(), "utf8").includes(fixture));

  const send = realtimeClient.send;
  const startTimers = realtimeClient.startTimers;
  const messages = [];
  realtimeClient.send = (message) => messages.push(message);
  realtimeClient.startTimers = () => {};
  try {
    for (let i = 0; i < 2; i++) {
      messages.length = 0;
      realtimeClient.handleServerEvent({ type: "session.created" });
      assert.ok(messages.some(message => message.session?.tools?.length));
    }
    emergency.trigger("verification");
    messages.length = 0;
    await orchestrator.handleToolCall("fixture", "open_app", "{}");
    assert.match(messages[0]?.item?.output || "", /全局急停/);
  } finally {
    emergency.reset();
    Object.assign(realtimeClient, { send, startTimers });
  }

  const auth = read("authorization");
  auth.grantAuthorization(["screen-capture"]);
  const activeWindow = visionManager.getActiveWindow;
  const captureEntireScreen = visionManager.captureEntireScreen;
  visionManager.getActiveWindow = async () => null;
  visionManager.captureEntireScreen = async () => assert.fail("active window must not capture the desktop");
  try {
    await assert.rejects(visionManager.captureWithMeta("active_window"), /活动窗口/);
  } finally {
    Object.assign(visionManager, { getActiveWindow: activeWindow, captureEntireScreen });
    auth.revokeAuthorization(["screen-capture"]);
  }
});
console.log("通过：凭证保护、任务产物往返、任务人工确认、输入失败不提交、审计脱敏、重连工具和急停");

if (live) {

if (orbPage) {
  const st = await orbPage.evaluate(() => (window.liquidOrb ? window.liquidOrb.getState() : null));
  ok(st === "idle", "球体 window.liquidOrb 就绪", `初始状态=${st}`);
}

// 3) 面板侧：捕获状态迁移与下行音频
if (panelPage) {
  await panelPage.evaluate(() => {
    window.__probe = { states: [], downChunks: 0, downBytes: 0, flushed: 0, msgs: 0 };
    window.jarvis.onStateChanged((p) => { window.__probe.states.push(p.state); });
    window.jarvis.onAudioChunkDown((p) => {
      if (p && p.pcmBase64) { window.__probe.downChunks++; window.__probe.downBytes += Math.floor(p.pcmBase64.length * 0.75); }
    });
    window.jarvis.onAudioFlush(() => { window.__probe.flushed++; });
    window.jarvis.onMessage(() => { window.__probe.msgs++; });
  });

  // 4) 启动会话（真实连接）
  console.log("\n启动实时语音会话（真实 WebSocket）...");
  const startRes = await panelPage.evaluate(() => window.jarvis.sessionStart());
  ok(startRes?.ok === true, "会话启动调用成功", JSON.stringify(startRes));

  // 等连接建立
  let connected = false;
  for (let i = 0; i < 30; i++) {
    const s = await panelPage.evaluate(() => window.__probe.states.slice());
    await new Promise((r) => setTimeout(r, 500));
    const status = await panelPage.evaluate(async () => {
      return await new Promise((res) => {
        const off = window.jarvis.onSessionStatus((st) => { clearTimeout(timer); off(); res(st); });
        const timer = setTimeout(() => { off(); res(null); }, 750);
        setTimeout(() => res(null), 800);
      });
    });
    if (status && status.connection === "connected") { connected = true; break; }
  }
  ok(connected, "WebSocket 真实连接建立（connection=connected）");

  // 5) 注入真实合成语音 -> 走应用真实音频上行路径
  //    说明：用「类人声」信号（基频滑动 + 谐波 + 包络），
  //    纯正弦/扫频会被服务端 VAD 判为非人声，导致模型只回一句描述而无完整应答。
  console.log("\n注入合成语音（走应用真实上行代码路径）...");
  await panelPage.evaluate(async () => {
    const rate = 24000;
    function humanLike(ms) {
      const n = Math.floor(rate * ms / 1000);
      const buf = new ArrayBuffer(n * 2); const view = new DataView(buf);
      for (let i = 0; i < n; i++) {
        const t = i / rate;
        // 基频在 85-180Hz 之间缓慢滑动（男声范围），叠加多次谐波与音节级包络
        const f0 = 120 + 35 * Math.sin(2 * Math.PI * 0.9 * t) + 12 * Math.sin(2 * Math.PI * 2.7 * t);
        const syl = Math.max(0, Math.sin(2 * Math.PI * 3.2 * t));       // 音节包络
        const env = 0.25 + 0.75 * syl;
        let v = 0;
        for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f0 * h * t) * (1 / h) * 3000;
        // 加一点噪声模拟辅音
        v += (Math.random() * 2 - 1) * 700 * (1 - syl);
        view.setInt16(i * 2, Math.max(-32000, Math.min(32000, Math.round(v * env))), true);
      }
      const bytes = new Uint8Array(buf); let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    }
    function silenceMs(ms) {
      const n = Math.floor(rate * ms / 1000);
      const bytes = new Uint8Array(n * 2);
      let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    }
    // 推 2.5 秒"说话"，再推静音让服务端 VAD 断句
    for (let i = 0; i < 5; i++) { window.jarvis.sendAudioChunkUp(humanLike(500)); await new Promise((r) => setTimeout(r, 400)); }
    for (let i = 0; i < 4; i++) { window.jarvis.sendAudioChunkUp(silenceMs(1000)); await new Promise((r) => setTimeout(r, 400)); }
  });

  // 6) 等模型响应（状态应经过 thinking -> speaking，且收到下行音频）
  console.log("\n等待模型响应...");
  let sawThinking = false, sawSpeaking = false, finalProbe = null;
  for (let i = 0; i < 60; i++) {
    finalProbe = await panelPage.evaluate(() => ({ ...window.__probe }));
    if (finalProbe.states.includes("thinking")) sawThinking = true;
    if (finalProbe.states.includes("speaking")) sawSpeaking = true;
    if (sawSpeaking && finalProbe.downChunks > 0) break;
    await new Promise((r) => setTimeout(r, 800));
  }
  ok(sawThinking, "状态机走到 thinking（服务端真实响应）");
  ok(sawSpeaking, "状态机走到 speaking（模型真实发声）");
  ok(finalProbe.downChunks > 0, "收到下行音频并送达渲染进程", `${finalProbe.downChunks} 分片 / ~${finalProbe.downBytes} 字节`);

  // 7) 打断
  console.log("\n验证打断...");
  const before = await panelPage.evaluate(() => window.__probe.downChunks);
  await panelPage.evaluate(() => window.jarvis.interrupt());
  await new Promise((r) => setTimeout(r, 2500));
  const after = await panelPage.evaluate(() => ({ ...window.__probe }));
  ok(after.flushed > 0, "打断已向渲染进程下发 flush（清空播放缓冲）", `flushed=${after.flushed}`);
  const delta = after.downChunks - before;
  console.log(`  打断后新增分片: ${delta}（应接近 0）`);
  ok(delta <= 3, "打断后不再持续推送音频");

  // 8) 停止会话
  await panelPage.evaluate(() => window.jarvis.sessionStop());
  await new Promise((r) => setTimeout(r, 1200));
  const endStates = await panelPage.evaluate(() => window.__probe.states);
  console.log("  完整状态迁移链:", endStates.join(" -> "));
  ok(endStates.length >= 2, "状态迁移链完整", endStates.join(" -> "));
}

console.log(`\n================ 应用内联调结果：通过 ${pass}，失败 ${fail} ================`);
// 证据目录可能尚未创建（如全新检出），先确保存在再落盘，避免脚本在收尾处崩溃。
const evidenceDir = path.join(ROOT, "docs", "evidence");
fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, "app-e2e.log"),
  `应用内真实端到端联调\n通过 ${pass}，失败 ${fail}\n`, "utf-8");
}
} finally {
  await app?.close();
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  } catch (error) {
    if (!["EPERM", "EBUSY"].includes(error.code)) throw error;
    console.warn("Windows 仍占用临时测试目录，已保留该目录供稍后清理。");
  }
}
process.exitCode = fail === 0 ? 0 : 1;
