/**
 * Jarvis V1 —— 公共类型与 IPC 契约（主进程 / 渲染进程 / preload 共用）
 *
 * 设计约束（来自架构评审）：
 * 1. 助手六态是唯一真源，由主进程状态机持有，其余模块只订阅。
 * 2. 所有外部网络调用（实时语音 WebSocket、视觉 HTTP、MCP 子进程）都在主进程，
 *    渲染进程永不接触 API Key。
 * 3. 球体只能通过 window.liquidOrb 的 4 个方法控制，不得注入样式或 DOM。
 */

/** 助手六态（与 Orb 源码 orbStateNames 一一对应，全小写） */
export const ASSISTANT_STATES = [
  "idle",
  "listening",
  "thinking",
  "executing",
  "speaking",
  "error",
] as const;

export type AssistantState = (typeof ASSISTANT_STATES)[number];

/** 球体四频段音频能量（0–1） */
export interface AudioBands {
  low: number;
  mid: number;
  high: number;
  all: number;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GpuCheckResult {
  supported: boolean;
  adapterInfo?: {
    vendor?: string;
    architecture?: string;
    device?: string;
    description?: string;
  };
  error?: string;
}

/** 聊天消息（主进程 → 聊天面板渲染） */
export interface ChatMessage {
  messageId: string;
  role: "user" | "assistant" | "system" | "tool";
  /** 正文（流式时会增量更新） */
  content: string;
  /** 思考内容（模型的 response.thinking.* 事件），可为空 */
  thinking?: string;
  timestamp: number;
  toolCall?: ToolCallView;
}

export interface ToolCallView {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "pending" | "executing" | "success" | "failed" | "rejected";
  result?: string;
  durationMs?: number;
}

/** 实时会话连接状态（主进程 → 界面） */
export interface SessionStatus {
  connection: "disconnected" | "connecting" | "connected" | "reconnecting" | "error";
  model: string;
  /** 距离官方 30 分钟硬上限的剩余秒数 */
  remainingSeconds: number;
  /** 距离主动重建（28 分钟）的剩余秒数 */
  rebuildInSeconds: number;
  hasApiKey: boolean;
  detail?: string;
}

/** 高风险操作人工确认请求 */
export interface SecurityConfirmRequest {
  requestId: string;
  riskLevel: "medium" | "high" | "critical";
  actionType:
    | "file_write"
    | "file_delete"
    | "terminal_command"
    | "kill_process"
    | "desktop_control"
    | "config_change"
    | "external_send";
  title: string;
  target: string;
  explanation: string;
  /**
   * 对外发送类确认的完整内容（项目书 P0：通信确认界面必须展示
   * 准确收件人、完整正文和附件清单；超时与窗口不可见均拒绝）
   */
  comm?: { recipient: string; body: string; attachments: string[] };
}

export interface SecurityConfirmResponse {
  requestId: string;
  approved: boolean;
}

/** 屏幕视觉结果 */
export interface VisionResult {
  success: boolean;
  /** 供界面展示缩略图（data URL） */
  previewDataUrl?: string;
  analysisText: string;
  errorMessage?: string;
  /** 视觉模型给出的可执行定位（图像像素空间，T07 第 3 节） */
  target?: { x: number; y: number; label?: string; confidence?: number };
  /** 截图对应的屏幕物理区域（坐标换算依据） */
  region?: { x: number; y: number; width: number; height: number };
  /** 截图自身像素尺寸 */
  imageSize?: { width: number; height: number };
}

/* ------------------------------------------------------------------ */
/* 桌面任务（跨软件长任务，与六态语音状态分离）                          */
/* ------------------------------------------------------------------ */

/** 任务状态（项目书 §2.1：queued/running/waiting_user/succeeded/failed/cancelled） */
export type TaskStatus = "queued" | "running" | "waiting_user" | "succeeded" | "failed" | "cancelled";

/** 任务类型（项目书 §2.2 三条示范流程 + 兜底） */
export type TaskKind = "browser_research" | "coding_agent" | "wechat_draft";

export interface TaskStep {
  stepId: string;
  title: string;
  status: "pending" | "running" | "done" | "failed" | "skipped" | "waiting_user";
  /** 执行动作描述 */
  action?: string;
  /** 观察证据摘要：窗口标识、UIA 元素或截图区域说明 */
  observation?: string;
  /** 验证条件 */
  verify?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

/** 任务待确认请求（waiting_user 时挂在任务上） */
export interface TaskConfirmRequest {
  requestId: string;
  kind: "action_policy" | "takeover" | "draft_review";
  title: string;
  detail: string;
  /** draft_review 时的草稿内容（联系人/正文/图片清单） */
  payload?: WechatDraftPayload;
}

/** 微信草稿（P3 阻塞期唯一交付形态：草稿 + 人工发送，绝不自动发送） */
export interface WechatDraftPayload {
  contact: string;
  text: string;
  /** 已核验存在的图片绝对路径清单 */
  images: string[];
  /** 缺失/可疑项，展示给用户核对 */
  warnings: string[];
  createdAt: number;
}

export interface DesktopTask {
  agentSubmission?: "not_started" | "pending" | "submitted";
  taskId: string;
  kind: TaskKind;
  /** 用户原始目标 */
  goal: string;
  /** 目标软件（展示名 / 配置键） */
  targetApp: string;
  steps: TaskStep[];
  status: TaskStatus;
  /** 允许的动作语义范围（ActionCategory 列表） */
  allowedActions: string[];
  createdAt: number;
  updatedAt: number;
  currentStepIndex: number;
  /** 最近一次观察摘要 */
  lastObservation?: string;
  /** 面板可见的进度说明 */
  progressNote?: string;
  result?: { summary: string; artifacts: string[] };
  error?: string;
  confirm?: TaskConfirmRequest | null;
}

/** 任务事件（主进程 → 面板） */
export interface TaskEvent {
  task: DesktopTask;
  change: "created" | "step" | "progress" | "status" | "confirm" | "result";
  message?: string;
}

/** 用户配置的目标软件档案（项目书 §2.2/P1：不硬编码某个 Agent 产品） */
export interface AppProfile {
  id: string;
  displayName: string;
  /** 窗口匹配：进程名（不区分大小写，如 "code"、"wechat"、"msedge"） */
  processNames: string[];
  /** 窗口匹配：标题包含（任一命中即可） */
  titleIncludes: string[];
  /** 启动方式（找不到窗口时使用） */
  launch?: { kind: "app" | "url"; value: string };
  /** 运行中判据：窗口文本/快照出现这些字样视为仍在运行 */
  runningMarkers: string[];
  /** 完成判据：出现这些字样视为完成 */
  doneMarkers: string[];
  /** 提交任务时发送的按键（默认 enter） */
  submitKeys: string;
  /** 结果提取方式：UIA 文本快照，或 Ctrl+A/Ctrl+C 剪贴板 */
  resultExtract: "uia_text" | "clipboard";
  enabled: boolean;
}

/* ------------------------------------------------------------------ */
/* 外部 MCP / 运行时配置                                                */
/* ------------------------------------------------------------------ */

/** 外部 MCP 服务器配置（stdio 传输） */
export interface McpServerConfig {
  /** 展示用名称，也用于工具名前缀，避免不同服务器的同名工具冲突 */
  name: string;
  /** 可执行文件，例如 "npx"、"node"、"python" */
  command: string;
  /** 启动参数，例如 ["-y", "@modelcontextprotocol/server-filesystem", "C:\\data"] */
  args?: string[];
  /** 额外环境变量 */
  env?: Record<string, string>;
  /** 是否启用，默认 true */
  enabled?: boolean;
}

/** 运行时可调配置（保存在 userData/config.json） */
export interface JarvisConfig {
  /** 配置结构版本，用于一次性迁移旧配置（当前为 2：全自动执行模式） */
  configVersion?: number;
  apiKey: string;
  realtimeModel: string;
  realtimeBaseUrl: string;
  voice: string;
  instructions: string;
  visionModel: string;
  visionBaseUrl: string;
  /** 自定义视觉 API Key（可选，为空则默认沿用主 apiKey） */
  visionApiKey?: string;
  /** MCP 允许访问的目录白名单（空数组视为未配置，将拒绝启动 MCP） */
  allowedDirectories: string[];
  /** 是否启用 MCP 工具执行 */
  mcpEnabled: boolean;
  /** 高风险操作是否必须人工确认 */
  confirmHighRisk: boolean;
  /** 鼠标操作前的高亮预览延时（毫秒，T07 第 6 节） */
  previewDelayMs: number;
  /** 是否允许助手代填密码/验证码等敏感输入（默认 false，T07 第 5 节） */
  allowSensitiveInput: boolean;
  /** 全局急停快捷键（Electron accelerator，T07 第 6 节） */
  emergencyStopAccelerator: string;
  /**
   * 是否启用自动更新检查（默认关闭）。
   *
   * 默认关闭的原因：本仓库通过 GitHub Releases 发布，CI 会按 run_number 递增版本号
   * （例如本机 1.0.0 装好后立刻被"更新"到上游 1.0.11）。若用户本地对源码做过修复，
   * 自动更新会用上游版本把本地修复整体覆盖掉，且更新过程会清空安装目录，
   * 表现为"装好的应用突然打不开/文件消失"。因此改为显式开启。
   */
  autoUpdate: boolean;
  /**
   * 外部 MCP 服务器列表（可选）。
   *
   * 让 Jarvis 能接上任意符合 MCP 协议的工具：
   *   - command/args：以子进程 + stdio 方式启动（最常用，如 npx 一个 MCP server）
   * 这些服务器的工具会与内置工具、DesktopCommander 工具一起下发给模型。
   */
  mcpServers?: McpServerConfig[];
  /** 审计/任务日志保留天数（默认 30，超期在启动时清理） */
  logRetentionDays?: number;
  /** 用户配置的目标软件档案（编码 Agent / 微信 / 浏览器等，项目书 §2.2） */
  appProfiles?: AppProfile[];
  /** 悬浮球主题（siri=经典默认；frost/opal/blueDrop/refractiveBlob/particleRibbon） */
  orbTheme?: string;
  /** 是否启用 AI 唱歌（生成歌曲并播放），默认 true */
  musicEnabled?: boolean;
  /** 音乐生成模型 ID（默认 stepaudio-3-music-preview） */
  musicModel?: string;
  /** 音乐生成接口地址（默认 https://api.stepfun.com） */
  musicBaseUrl?: string;
  /** 音乐生成专属 API Key（可选，为空则沿用主 apiKey） */
  musicApiKey?: string;
  /**
   * 悬浮球基准尺寸（像素，钳制在 80~400，默认 260）。
   * 窗口 resizable:false，尺寸只由代码设置，不开放边框拖拽；此值即「手动尺寸」。
   */
  orbSize?: number;
  /**
   * 是否让悬浮球随助手状态轻微自适应缩放（默认关闭）。
   * 开启后仅在 orbSize 基准上乘倍率（聆听 ×1.06 / 播报 ×1.12），不改写基准。
   */
  orbAutoScale?: boolean;
  /** 信息简报（get_briefing）总开关，默认 true */
  briefEnabled?: boolean;
  /** 简报整理模型 ID；留空 = 复用视觉模型（与视觉共用端点与 Key） */
  briefModel?: string;
  /** 简报整理接口地址（OpenAI 兼容）；填写后必须同时填 briefModel / briefApiKey */
  briefBaseUrl?: string;
  /** 简报整理专属 Key（仅在填写了 briefBaseUrl 时使用） */
  briefApiKey?: string;
  /** 新闻 RSS 源，每项一个 URL；空数组 = 使用内置默认 */
  briefNewsFeeds?: string[];
  /**
   * 是否启用 WebGPU/GPU 兼容命令行开关（默认 true，保持既有行为）。
   *
   * 启用时会追加 enable-unsafe-webgpu / ignore-gpu-blocklist / enable-gpu-rasterization，
   * 让黑名单驱动也能跑 WebGPU；但这会放大崩溃面。关闭后不再追加这些开关，
   * 供驱动不稳定、GPU 进程反复崩溃的机器规避。
   *
   * 该字段在 app ready 之前同步读取，修改后需重启应用才生效。
   */
  gpuCompatFlags?: boolean;
  /** GitHub Token（可选，仅用于提高 Search API 限额，读公开仓库不需要任何权限） */
  githubToken?: string;
  /**
   * 单个工具执行的最长看门狗时长（毫秒，默认 600_000 = 10 分钟）。
   * 长任务（编译 / npm install / 训练）会超过旧的 60s 固定值而被强制中断。
   */
  toolWatchdogMs?: number;
}

/* ------------------------------------------------------------------ */
/* IPC 通道名                                                          */
/* ------------------------------------------------------------------ */

export const IPC = {
  // —— 球体：渲染进程 → 主进程的探测与事件 ——
  ORB_ON_READY: "orb:on-ready",
  ORB_ON_ERROR: "orb:on-error",
  ORB_GET_STATE: "orb:get-state",
  ORB_SET_STATE: "orb:set-state",
  ORB_SET_AUDIO_BANDS: "orb:set-audio-bands",
  // 悬浮球尺寸：渲染 → 主请求设置尺寸；主 → 渲染广播当前生效尺寸
  ORB_SET_SIZE: "orb:set-size",
  ORB_SIZE_CHANGED: "orb:size-changed",
  // 悬浮球宿主侧兜底恢复：面板查询当前恢复进度；面板手动触发一次立即恢复
  ORB_RECOVERY_STATUS: "orb:recovery-status",
  ORB_RETRY_RECOVERY: "orb:retry-recovery",

  // —— 窗口交互 ——
  WINDOW_SET_IGNORE_MOUSE: "window:set-ignore-mouse",
  WINDOW_START_DRAG: "window:start-drag",
  WINDOW_STOP_DRAG: "window:stop-drag",
  WINDOW_TOGGLE_PANEL: "window:toggle-panel",
  WINDOW_QUIT: "window:quit",

  // —— 音频（渲染进程采集/播放 ↔ 主进程转发）——
  AUDIO_CAPTURE_START: "audio:capture-start",
  AUDIO_CAPTURE_STOP: "audio:capture-stop",
  AUDIO_CHUNK_UP: "audio:chunk-up", // 渲染 → 主：麦克风 PCM16 base64
  AUDIO_CHUNK_DOWN: "audio:chunk-down", // 主 → 渲染：模型音频 PCM16 base64
  AUDIO_FLUSH: "audio:flush", // 主 → 渲染：立即清空播放缓冲（打断）
  AUDIO_BANDS: "audio:bands", // 渲染 → 主：算好的四频段
  AUDIO_STATE: "audio:state", // 主 → 渲染：采集/播放开关

  // —— 会话 ——
  SESSION_STATUS: "session:status",
  SESSION_RECONNECT: "session:reconnect",
  SESSION_START: "session:start",
  SESSION_STOP: "session:stop",

  // —— 状态机广播 ——
  STATE_CHANGED: "state:changed",

  // —— 聊天 ——
  CHAT_SEND_TEXT: "chat:send-text",
  CHAT_MESSAGE: "chat:message",
  CHAT_INTERRUPT: "chat:interrupt",

  // —— 工具（MCP）——
  TOOL_CONFIRM_REQUEST: "tool:confirm-request",
  TOOL_CONFIRM_RESPONSE: "tool:confirm-response",
  TOOL_LIST: "tool:list",

  // —— 全局急停 ——
  EMERGENCY_STOP_STATUS: "emergency-stop:status",
  EMERGENCY_STOP_RESET: "emergency-stop:reset",

  // —— 视觉 ——
  VISION_CAPTURE: "vision:capture",

  // —— 配置 ——
  CONFIG_GET: "config:get",
  CONFIG_SET: "config:set",

  // —— 长期记忆 ——
  MEMORY_GET: "memory:get",
  MEMORY_ADD: "memory:add",
  MEMORY_REMOVE: "memory:remove",
  MEMORY_CLEAR: "memory:clear",

  // —— 诊断日志 ——
  DIAG_ERRORS: "diag:errors",
  DIAG_CLEAR_ERRORS: "diag:clear-errors",
  DIAG_OPEN_DIR: "diag:open-dir",

  // —— 音色 ——
  VOICE_LIST: "voice:list",
  VOICE_VALIDATE: "voice:validate",

  // —— AI 唱歌（主 → 渲染：生成的歌曲音频，base64 mp3） ——
  MUSIC_PLAY: "music:play",

  // —— 外部 MCP ——
  MCP_EXT_STATUS: "mcp-ext:status",
  MCP_EXT_RELOAD: "mcp-ext:reload",
  MCP_EXT_TEST: "mcp-ext:test",
  MCP_EXT_LIST_PRESETS: "mcp-ext:presets",
  MCP_EXT_INSTALL_WMCP: "mcp-ext:install-wmcp",

  // —— 桌面任务（跨软件长任务） ——
  TASK_LIST: "task:list",
  TASK_CREATE: "task:create",
  TASK_ACTION: "task:action",
  TASK_EVENT: "task:event",
  TASK_RESULT_PAGE: "task:result-page",
  TASKS_STOP_ALL: "tasks:stop-all",

  // —— 目标软件档案 ——
  APP_PROFILES_GET: "app-profiles:get",
  APP_PROFILES_SET: "app-profiles:set",

  // —— 能力授权（屏幕/键鼠/对外发送，撤回可持续生效） ——
  AUTHZ_GET: "authz:get",
  AUTHZ_GRANT: "authz:grant",
  AUTHZ_REVOKE: "authz:revoke",

  // —— WebGPU 自检 ——
  GPU_CHECK: "gpu:check",
} as const;
