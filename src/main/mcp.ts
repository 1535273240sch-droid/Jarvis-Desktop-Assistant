import { EventEmitter } from "node:events";
import * as path from "node:path";
import * as fs from "node:fs";
import { app } from "electron";
import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { logger } from "./logger";
import { configManager } from "./config";
import { safetyManager } from "./safety";
import { getTriggerCount, isStopped, onStop } from "./emergency-stop";
import { userDataDir } from "./user-path";
import { sanitizeToolOutput } from "./prompt-guard";
import type { SecurityConfirmRequest } from "../common/types";

/**
 * DesktopCommanderMCP 客户端（stdio 子进程）。
 *
 * 重要事实（已核实，写进架构的硬约束）：
 * - 该 MCP **没有任何截图 / 视觉 / 鼠标 / 键盘工具**。任务书第四阶段的桌面控制与
 *   视觉能力由本项目的 vision.ts（desktopCapturer + 视觉 HTTP）承担，不走 MCP。
 * - 它只提供 终端 / 文件系统 / 文本编辑 / 配置 类工具。
 * - 其 allowedDirectories **不约束终端命令**且可被绕过，故本模块在其之上叠加
 *   应用级安全闸门（safety.ts），对高危命令与敏感工具强制人工确认。
 *
 * 协议说明：MCP 走 JSON-RPC 2.0 over stdio（换行分隔）。这里实现最小可用子集：
 * initialize -> tools/list -> tools/call。之所以手写而不引第三方 SDK，
 * 是为了让依赖面最小、行为可完全掌控（避免上游版本漂移）。
 */

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

/** 暴露给模型的工具白名单（按任务书六项能力裁剪，避免工具过多导致模型选错） */
const EXPOSED_TOOLS = new Set([
  // 终端执行 / 打开软件 / 打开网页 / 项目创建
  "start_process",
  "interact_with_process",
  "read_process_output",
  "list_processes",
  // 文件管理
  "read_file",
  "write_file",
  "list_directory",
  "create_directory",
  "move_file",
  "get_file_info",
  // 代码生成（定向编辑）
  "edit_block",
  // 搜索
  "start_search",
]);

export class McpClient extends EventEmitter {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; timer: NodeJS.Timeout }>();
  private stdoutBuffer = "";
  private tools: McpTool[] = [];
  private initialized = false;
  private starting?: ReturnType<McpClient["startServer"]>;
  // [supervisor patch] 崩溃自动重启的退避状态
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  // [R-30] 目录白名单下发失败后的失败关闭标记：抑制自动重启，避免反复拉起不受白名单约束的子进程
  private failClosed = false;

  isReady(): boolean {
    return this.initialized && this.proc !== null && !this.proc.killed;
  }

  /** [supervisor patch] 内置 MCP 崩溃自动重启：指数退避 2s/4s/8s/…/30s */
  private scheduleMcpRestart(attempts: number): void {
    // R-30：目录白名单下发失败触发的失败关闭是有意终止，不得再自动重启
    //（否则会形成 spawn → 握手 → 下发失败 → kill 的无限循环）。
    if (this.failClosed) return;
    this.restartAttempts = attempts;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const delayMs = Math.min(30000, 2000 * Math.pow(2, Math.max(0, attempts - 1)));
    logger.info(`[MCP Supervisor] 将在 ${delayMs}ms 后自动重启内置 MCP（第 ${attempts} 次）`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.failClosed) return;
      if (this.proc || this.isReady()) return;
      this.start()
        .then((r) => {
          if (r.ok) {
            logger.info("[MCP Supervisor] 内置 MCP 已自动重启");
          } else if (this.failClosed) {
            logger.warn(`[MCP Supervisor] 因目录白名单下发失败而失败关闭，停止自动重试：${r.reason}`);
          } else {
            logger.warn(`[MCP Supervisor] 重启未成功：${r.reason}（继续退避重试）`);
            this.scheduleMcpRestart(attempts + 1);
          }
        })
        .catch(() => {
          if (!this.failClosed) this.scheduleMcpRestart(attempts + 1);
        });
    }, delayMs);
  }

  getTools(): McpTool[] {
    return [...this.tools];
  }

  /** 定位内置的 desktop-commander 包入口 */
  private resolveServerEntry(): string | null {
    const candidates: string[] = [];

    // 1) 通过 node 解析（打包后位于 app.asar 内）
    try {
      candidates.push(
        require.resolve("@wonderwhy-er/desktop-commander/dist/index.js", { paths: [__dirname] })
      );
    } catch {
      /* 未安装则忽略 */
    }

    // 2) 显式候选路径。ASAR 内的入口由 Electron Node 模式加载。
    const resRoot = process.resourcesPath || "";
    candidates.push(
      path.join(resRoot, "app.asar.unpacked", "node_modules", "@wonderwhy-er", "desktop-commander", "dist", "index.js"),
      path.join(app?.getAppPath?.() || path.join(__dirname, "..", ".."), "node_modules", "@wonderwhy-er", "desktop-commander", "dist", "index.js")
    );

    for (const raw of candidates) {
      if (!raw) continue;
      // Node 模式读取归档内脚本和依赖，子进程 cwd 始终使用真实目录。
      const real = raw.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`).replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
      for (const cand of [raw, real]) {
        try {
          if (fs.existsSync(cand)) return cand;
        } catch {
          /* ignore */
        }
      }
    }
    return null;
  }

  async start(): Promise<{ ok: boolean; reason?: string }> {
    if (isStopped()) return { ok: false, reason: "全局急停生效中" };
    if (this.isReady()) return { ok: true };
    if (this.starting) return this.starting;
    this.starting = this.startServer().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async reconfigure(): Promise<void> {
    const wasActive = Boolean(this.proc || this.starting);
    this.stop();
    await this.starting;
    if (wasActive && safetyManager.validateMcpPreconditions().ok && !isStopped()) await this.start();
  }

  private async startServer(): Promise<{ ok: boolean; reason?: string }> {
    const pre = safetyManager.validateMcpPreconditions();
    if (!pre.ok) {
      logger.warn(`[MCP] 未启动：${pre.reason}`);
      this.emit("unavailable", pre.reason);
      return { ok: false, reason: pre.reason };
    }

    const entry = this.resolveServerEntry();
    if (!entry) {
      const reason = "未找到内置的 DesktopCommanderMCP。请在项目根执行依赖安装（npm install）。";
      logger.warn(`[MCP] 未启动：${reason}`);
      this.emit("unavailable", reason);
      return { ok: false, reason };
    }

    try {
      const profile = path.join(userDataDir(), "mcp-profile");
      fs.mkdirSync(profile, { recursive: true });
      const { STEPFUN_API_KEY, GH_TOKEN, GITHUB_TOKEN, NODE_OPTIONS, ...env } = process.env;
      this.proc = spawn(process.execPath, [entry], {
        cwd: userDataDir(),
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...env,
          USERPROFILE: profile,
          HOME: profile,
          // 让子进程知道这是被 Electron 启动（避免误用 electron 的 node）
          ELECTRON_RUN_AS_NODE: "1",
          // 阻断 puppeteer 运行时下载 Chrome。
          //
          // puppeteer 只是 md-to-pdf 的传递依赖，而本项目暴露给模型的 12 个工具里
          // 没有任何浏览器/PDF 生成能力，Chrome 完全用不上。
          // 不阻断的后果（本机实测）：子进程启动后开始下载 Chrome，
          // stderr 按进度逐行输出，被本模块原样转发进日志 —— 单次会话产生
          // 数万行 WARN、日志涨到近 2MB，且 logger 是同步写盘，直接拖慢主进程。
          PUPPETEER_SKIP_DOWNLOAD: "1",
          PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "1",
          PUPPETEER_EXECUTABLE_PATH: "",
          // DesktopCommander 自身的遥测关闭（减少无关网络与日志噪音）
          DISABLE_TELEMETRY: "1",
          DESKTOP_COMMANDER_TELEMETRY: "0",
        },
      });
    } catch (e) {
      const reason = `MCP 子进程启动失败：${(e as Error).message}`;
      logger.error(`[MCP] ${reason}`);
      this.emit("unavailable", reason);
      return { ok: false, reason };
    }

    const proc = this.proc;
    this.stdoutBuffer = "";
    proc.stdout?.on("data", (chunk: Buffer) => { if (this.proc === proc) this.onStdout(chunk); });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      const s = chunk.toString().trim();
      if (!s) return;
      // Chrome 下载进度这类逐行刷屏的 stderr 直接丢弃（即便上面的环境变量没生效，
      // 也不至于把日志冲爆）。真正有价值的报错仍然照常记录。
      if (/Downloading Chrome|chrome-headless-shell|^\[?\d+%\]?$/i.test(s)) return;
      logger.warn("[MCP] 子进程报告诊断信息");
    });
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      logger.warn(`[MCP] 子进程退出 code=${code} signal=${signal}`);
      const wasFailClosed = this.failClosed;
      this.failClosed = false;
      this.initialized = false;
      this.proc = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.resolve({ jsonrpc: "2.0", id: -1, error: { code: -32000, message: "MCP 子进程已退出" } });
      }
      this.pending.clear();
      this.emit("exited", { code, signal });
      // [R-30] 失败关闭是有意终止，不触发崩溃自动重启
      if (wasFailClosed) {
        logger.warn("[MCP] 因目录白名单下发失败而失败关闭，不自动重启");
        return;
      }
      // [supervisor patch] 崩溃自动重启；应用退出随进程消亡，无需停止路径
      if (!configManager.get().mcpEnabled) return;
      this.scheduleMcpRestart(this.restartAttempts + 1);
    });
    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      logger.error("[MCP] 子进程错误:", (err as NodeJS.ErrnoException).code ?? err.name);
      this.stop();
    });
    proc.stdin?.on("error", () => { if (this.proc === proc) this.stop(); });

    // MCP 握手
    try {
      const init = await this.rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "jarvis-desktop-assistant", version: "1.0.0" },
      });
      if (init.error) throw new Error(init.error.message);
      this.notify("notifications/initialized", {});
      if (this.proc !== proc) return { ok: false, reason: "MCP 启动已取消" };
      // [supervisor patch] 稳定运行后清零退避计数
      this.restartAttempts = 0;
      logger.info("[MCP] 初始化完成");
    } catch (e) {
      const reason = `MCP 初始化失败：${(e as Error).message}`;
      logger.error(`[MCP] ${reason}`);
      return { ok: false, reason };
    }

    // 把本应用的目录白名单真正推给 MCP 服务端。
    //
    // 为什么不推不行：DesktopCommander 的 allowedDirectories 默认是空数组，
    // 而其语义是「空数组 = 整个文件系统可访问」（详见其 set_config_value 说明）。
    // 也就是说，光在 Jarvis 面板里填白名单只挡住了安全模块自己的判断，
    // 子进程侧依然可以读写任意路径 —— 白名单形同虚设。
    //
    // 失败关闭（R-30）：下发失败时子进程仍保持默认的「全盘可访问」，此时绝不能继续
    // 把 read_file/write_file/move_file 等工具暴露给模型。因此终止子进程、清空工具、
    // 把本次启动标记为失败返回。
    const applied = await this.applyAllowedDirectories();
    if (this.proc !== proc) return { ok: false, reason: "MCP 启动已取消" };
    if (!applied.ok) {
      const reason = `目录白名单下发失败，内置 MCP 已失败关闭：${applied.reason}`;
      logger.error(`[MCP] ${reason}`);
      this.failClosed = true;
      this.tools = [];
      this.emit("tools", this.tools);
      this.stop();
      this.emit("unavailable", reason);
      return { ok: false, reason };
    }
    // 白名单下发成功：清除失败关闭标志，恢复正常状态与崩溃自动重启能力。
    this.failClosed = false;

    // 工具发现
    try {
      const list = await this.rpc("tools/list", {});
      if (this.proc !== proc) return { ok: false, reason: "MCP 启动已取消" };
      if (list.error) throw new Error(list.error.message);
      const all: McpTool[] = list.result?.tools || [];
      this.tools = all.filter((t) => EXPOSED_TOOLS.has(t.name));
      this.initialized = true;
      logger.info(
        `[MCP] 工具发现：共 ${all.length} 个，其中暴露给模型 ${this.tools.length} 个（${this.tools.map((t) => t.name).join(", ")}）`
      );
      this.emit("tools", this.tools);
    } catch (e) {
      logger.error("[MCP] 工具发现失败:", e);
      this.stop();
      return { ok: false, reason: "MCP 工具发现失败" };
    }

    return { ok: true };
  }

  /**
   * 把应用配置里的目录白名单同步到 DesktopCommander 服务端。
   *
   * 注意这是**内置直调**，不走 callTool，因此不触发 set_config_value 的敏感工具确认
   * —— 这里下发的是用户自己在设置面板里填写的白名单，不是模型提出的请求。
   * 白名单为空时不下发（安全模块已在此之前拒绝启动 MCP）。
   */
  private async applyAllowedDirectories(): Promise<{ ok: boolean; reason?: string }> {
    const dirs = configManager.get().allowedDirectories || [];
    if (!dirs.length) return { ok: false, reason: "目录白名单为空" };
    try {
      const res = await this.rpc("tools/call", {
        name: "set_config_value",
        arguments: { key: "allowedDirectories", value: dirs },
      });
      if (res.error || res.result?.isError) {
        const detail = res.error?.message || JSON.stringify(res.result).slice(0, 200);
        logger.warn(`[MCP] 下发目录白名单失败（文件操作可能不受白名单约束）：${detail}`);
        this.emit("unavailable", `目录白名单下发失败：${detail}`);
        return { ok: false, reason: detail };
      }
      logger.info(`[MCP] 已下发目录白名单（${dirs.length} 个）：${dirs.join(" | ")}`);
      safetyManager.audit("mcp_allowed_dirs_applied", { count: dirs.length, dirs });
      return { ok: true };
    } catch (e) {
      const detail = (e as Error).message;
      logger.warn("[MCP] 下发目录白名单异常:", detail);
      return { ok: false, reason: detail };
    }
  }

  stop(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.cancelAllInFlight("MCP 已停止");
    const hadTools = this.tools.length > 0;
    this.tools = [];
    this.initialized = false;
    if (this.proc) {
      try {
        if (process.platform === "win32" && this.proc.pid) {
          // 服务器是 Jarvis.exe(ELECTRON_RUN_AS_NODE) 的直接子进程，但它自己还会
          // 拉起终端会话（start_process 的交互式进程）；Windows 不级联杀子进程，
          // 只 kill() 服务器会把那些会话留成孤儿，所以连整棵进程树一起清。
          spawnSync("taskkill", ["/pid", String(this.proc.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          this.proc.kill();
        }
      } catch {
        /* ignore */
      }
      this.proc = null;
    }
    if (hadTools) this.emit("tools", this.tools);
  }

  /* ---------------- JSON-RPC ---------------- */

  private notify(method: string, params: unknown): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  private rpc(method: string, params: unknown, timeoutMs = 60_000): Promise<JsonRpcResponse> {
    return new Promise((resolve) => {
      if (!this.proc?.stdin?.writable) {
        resolve({ jsonrpc: "2.0", id: -1, error: { code: -32000, message: "MCP 子进程不可用" } });
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ jsonrpc: "2.0", id, error: { code: -32001, message: `调用 ${method} 超时（${timeoutMs}ms）` } });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString();
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        // 非 JSON 输出（如启动横幅）忽略
        continue;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg as JsonRpcResponse);
      } else if (msg.method) {
        // 服务端主动通知，记录即可
        logger.info(`[MCP notification] ${msg.method}`);
      }
    }
  }

  /* ---------------- 工具调用（含安全闸门） ---------------- */

  /**
   * Windows 命令归一化，消除「同一句话有时成功有时失败」。
   *
   * 实测（本机真实复现）：模型为「帮我打开浏览器」生成的命令是
   *   start_process({command:"start chrome", timeout_ms:5000})
   * 有时带 shell:"cmd"、有时不带。DesktopCommander 在未指定 shell 时默认用
   * powershell.exe，而 `start` 是 cmd 的内建命令、在 PowerShell 里不存在，
   * 于是同样一句"打开浏览器"会因为模型这次有没有填 shell 而成功或失败 ——
   * 用户体感就是「有时候能打开，有时候打不开」。
   *
   * 这里做确定性补正：
   *   - 命令以 cmd 内建动词（start/echo/dir/copy/move/del/type/set 等）开头时，
   *     强制 shell=cmd；
   *   - 命令行里出现 "start <程序名>" 且程序名未加引号时，补成 start "" <程序名>，
   *     避免带参数的路径被 start 当成窗口标题。
   */
  private normalizeWindowsArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
    if (process.platform !== "win32") return args;
    if (toolName !== "start_process" && toolName !== "interact_with_process") return args;
    const cmd = typeof args.command === "string" ? args.command : "";
    if (!cmd) return args;

    const out: Record<string, unknown> = { ...args };
    const first = cmd.trim().split(/\s+/)[0]?.toLowerCase() || "";
    const CMD_BUILTINS = new Set([
      "start", "echo", "dir", "copy", "move", "del", "erase", "type", "set",
      "md", "mkdir", "rd", "rmdir", "cls", "ren", "rename", "cd", "chdir", "ver", "vol", "tree", "path",
    ]);
    if (!out.shell && CMD_BUILTINS.has(first)) {
      out.shell = "cmd";
      logger.info(`[MCP] 命令归一化：为 "${first} ..." 补上 shell=cmd（PowerShell 不识别该内建命令）`);
    }

    // start 后面跟未加引号的程序名时，插入空的窗口标题占位
    if (/^start\s+(?!""\s)/i.test(String(out.command).trim())) {
      const raw = String(out.command).trim().replace(/^start\s+/i, "");
      out.command = `start "" ${raw}`;
      logger.info(`[MCP] 命令归一化：start 后补空窗口标题 -> ${out.command}`);
    }
    return out;
  }

  /**
   * 取消全部挂起中的调用（急停时由 onStop 触发）：等待立即结束、结果丢弃。
   */
  cancelAllInFlight(reason: string): number {
    let n = 0;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ jsonrpc: "2.0", id: -1, error: { code: -32002, message: `急停：${reason}，等待已中止` } });
      n += 1;
    }
    this.pending.clear();
    if (n) logger.warn(`[MCP] 急停：已中止 ${n} 个挂起中的内置 MCP 调用`);
    return n;
  }

  /**
   * 执行一次工具调用。
   * 流程：参数归一化 -> 急停检查 -> ActionPolicy 语义分类 -> 必要时人工确认 -> 调用 -> 审计。
   */
  async callTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ ok: boolean; output: string; rejected?: boolean }> {
    const started = Date.now();
    const proc = this.proc;
    const stopCount = getTriggerCount();
    args = this.normalizeWindowsArgs(toolName, args);

    // 0) 急停：阻断一切新的桌面/命令动作（A4）
    if (isStopped()) {
      safetyManager.auditToolCall(toolName, args, "rejected", 0, "全局急停生效中");
      return { ok: false, output: "全局急停生效中，已拒绝执行该工具。请先在面板解除急停。", rejected: true };
    }

    if (!this.isReady() || !safetyManager.validateMcpPreconditions().ok) {
      return { ok: false, output: "MCP 未就绪，无法执行工具。" };
    }

    if (!this.tools.some((tool) => tool.name === toolName)) {
      return { ok: false, output: "此工具未开放。", rejected: true };
    }

    // 1. ActionPolicy 语义分类：external_send / account_or_payment / unknown
    //    一律独立确认，不受 confirmHighRisk 全局开关豁免（项目书 P0）。
    const cls = safetyManager.classifyAction("builtin", toolName, args);
    if (cls.needsConfirm) {
      const approved = await safetyManager.requestConfirmation({
        requestId: `cfm_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`,
        riskLevel: cls.risk === "critical" ? "critical" : "high",
        actionType: "terminal_command",
        title: `是否允许执行：${toolName}`,
        target: String(
          (args.command as string) ||
            (args.path as string) ||
            (args.filePath as string) ||
            JSON.stringify(args).slice(0, 200)
        ),
        explanation: `${cls.label}\n\n该动作类型（${cls.category}）必须逐次确认，执行模式开关对此无效。`,
      });
      if (!approved) {
        safetyManager.auditToolCall(toolName, args, "rejected", Date.now() - started);
        return { ok: false, output: "用户拒绝执行该操作。请勿重试，改为向用户说明原因或提供替代方案。", rejected: true };
      }
    } else {
      // 2. 其余类别沿用既有的确认策略
      const risk = safetyManager.needsConfirmation(toolName, args);
      if (risk.need) {
        const cfg = configManager.get();
        if (!cfg.confirmHighRisk) {
          safetyManager.audit("auto_approved", {
            toolName,
            label: risk.label,
            argumentCount: Object.keys(args).length,
          });
          logger.info(`[MCP] 全自动模式放行：${toolName} (${risk.label})`);
        } else {
          const req: SecurityConfirmRequest = {
            requestId: `cfm_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`,
            riskLevel: risk.level,
            actionType: toolName === "start_process" ? "terminal_command" : "file_write",
            title: `是否允许执行：${toolName}`,
            target: String(
              (args.command as string) ||
                (args.path as string) ||
                (args.filePath as string) ||
                JSON.stringify(args).slice(0, 200)
            ),
            explanation: `${risk.label}\n\n参数：${JSON.stringify(args, null, 2).slice(0, 800)}`,
          };

          logger.info(`[MCP] 高风险操作需人工确认：${toolName} (${risk.label})`);
          const approved = await safetyManager.requestConfirmation(req);
          if (!approved) {
            safetyManager.auditToolCall(toolName, args, "rejected", Date.now() - started);
            return { ok: false, output: "用户拒绝执行该操作。请勿重试，改为向用户说明原因或提供替代方案。", rejected: true };
          }
        }
      }
    }

    // 审批等待期间，急停或目录更新都会作废这次调用。
    if (isStopped() || stopCount !== getTriggerCount() || this.proc !== proc || !this.isReady()) {
      return { ok: false, output: "调用已中止，请重新发起。", rejected: true };
    }
    try {
      const res = await this.rpc("tools/call", { name: toolName, arguments: args }, 90_000);
      const dur = Date.now() - started;

      if (res.error) {
        safetyManager.auditToolCall(toolName, args, "error", dur, res.error.message);
        return { ok: false, output: `工具执行出错：${res.error.message}` };
      }

      const content = res.result?.content;
      let text = "";
      if (Array.isArray(content)) {
        text = content
          .map((c: any) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
          .join("\n");
      } else if (typeof res.result === "string") {
        text = res.result;
      } else {
        text = JSON.stringify(res.result ?? {});
      }

      const isError = Boolean(res.result?.isError);
      safetyManager.auditToolCall(toolName, args, isError ? "failed" : "success", dur, text);
      // 工具结果按「不可信外部内容」包裹，防止文件/命令输出里的文字变成指令
      const safeText = sanitizeToolOutput(text || "", "desktop-commander");
      return { ok: !isError, output: safeText || (isError ? "工具返回错误（无详情）" : "执行完成（无输出）") };
    } catch (e) {
      const dur = Date.now() - started;
      safetyManager.auditToolCall(toolName, args, "error", dur, (e as Error).message);
      return { ok: false, output: `工具调用异常：${(e as Error).message}` };
    }
  }

  /**
   * 把 MCP 工具转换为模型可用的 function 定义。
   * StepFun 约束：name ≤64 字符，仅英文数字与 `_` `-`。
   */
  toModelTools(): Array<Record<string, unknown>> {
    return this.tools.map((t) => ({
      type: "function",
      function: {
        name: sanitizeToolName(t.name),
        description: (t.description || `${t.name} 工具`).slice(0, 1024),
        parameters: t.inputSchema || { type: "object", properties: {} },
      },
    }));
  }
}

// 急停：中止全部挂起调用（新调用由 callTool 入口 isStopped 阻断）
onStop((reason) => mcpClient.cancelAllInFlight(reason));

/** 把工具名规范化到 StepFun 允许的字符集与长度 */
export function sanitizeToolName(name: string): string {
  let n = name.replace(/[^A-Za-z0-9_-]/g, "_");
  if (n.length > 64) n = n.slice(0, 64);
  return n;
}

export const mcpClient = new McpClient();
