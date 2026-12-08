import { desktopCapturer, screen } from "electron";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { logger } from "./logger";
import { configManager } from "./config";
import { safetyManager } from "./safety";
import { isAuthorized } from "./authorization";
import { parseVisionTarget, stripTargetJson, COORDINATE_CONTRACT } from "./vision-target";
import type { VisionResult } from "../common/types";

/**
 * 屏幕视觉通道。
 *
 * 架构要点（本项目最重要的一条约束）：
 * 实时语音 WebSocket 的 modalities 固定为 ["text","audio"]，**推不了图像**。
 * 所以「看屏幕」必须走一条独立的 HTTP 通道：
 *   截图(desktopCapturer) -> 编码 -> HTTP POST 视觉模型 -> 文本 -> 回注实时会话
 *
 * 技术选型说明：截图用 Electron 内置的 desktopCapturer；当前窗口识别与鼠标键盘
 * 通过 PowerShell + Win32 API 实现，**不引入 nut.js/robotjs 这类原生模块**，
 * 从而避免 Electron ABI 重建与打包解包问题。代价是单次调用有约 100–300ms 的
 * PowerShell 启动开销，对「点击一次按钮」这类交互可以接受。
 *
 * T07 关键升级（坐标定位）：
 *  - 活动窗口截图按**窗口物理像素尺寸**请求缩略图，保证图像与屏幕 region 一一对应；
 *  - 视觉模型按约定在回复里附一段坐标 JSON（阶跃官方无 grounding 接口，
 *    这是结构化文本输出约定，见 vision-target.ts）；
 *  - understand() 返回图像空间坐标 + region，由 desktop-control 的
 *    coordinate-mapping 换算成屏幕物理坐标（绝不在此处手算）。
 */

export interface ActiveWindowInfo {
  hwnd: number;
  title: string;
  processName: string;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

export interface CaptureMeta {
  png: Buffer;
  /** 截图对应的屏幕物理区域（虚拟桌面坐标，多显示器左侧为负） */
  region: { x: number; y: number; width: number; height: number };
  /** 截图自身像素尺寸（可能被压缩，未必等于 region） */
  width: number;
  height: number;
  displayId: string;
}

function runPowerShell(script: string, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    // 中文 Windows 上 PowerShell 默认按当前控制台代码页（GBK）输出 stdout，
    // 而 Node 按 UTF-8 解码，中文窗口标题会变成 "?????"。
    // 一旦标题被破坏，「按标题匹配捕获源」就会失配、退回整屏，
    // 表现为「让他看屏幕，他一直在看却不知道看的是什么」。
    // 因此强制 PowerShell 以 UTF-8 输出。
    const wrapped = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${script}`;
    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      wrapped,
    ];
    execFile(
      "powershell.exe",
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`PowerShell 执行失败: ${err.message} ${String(stderr).slice(0, 300)}`));
          return;
        }
        resolve(String(stdout).trim());
      }
    );
  });
}

class VisionManager {
  /* ---------------- 截图 ---------------- */

  /** 抓取屏幕或活动窗口，返回 PNG Buffer（兼容旧调用方） */
  async captureScreen(target: "entire_screen" | "active_window" = "entire_screen"): Promise<Buffer> {
    const meta = await this.captureWithMeta(target);
    return meta.png;
  }

  /**
   * 抓取屏幕或活动窗口，带回坐标换算所需的元数据。
   * 活动窗口按窗口物理尺寸请求原图：thumbnailSize 与窗口尺寸一致时
   * desktopCapturer 不会二次缩放，图像像素与屏幕物理像素一一对应。
   */
  async captureWithMeta(target: "entire_screen" | "active_window" = "entire_screen"): Promise<CaptureMeta> {
    // 屏幕录制需用户授权（可在面板撤回且撤回持久生效）；不再自动落盘授权
    if (!isAuthorized("screen-capture")) {
      safetyManager.audit("vision_capture_unauthorized", { target });
      throw new Error("屏幕录制能力尚未授权或已被撤回，请在面板「设置 → 能力授权」中开启后重试。");
    }

    if (target === "entire_screen") return this.captureEntireScreen();
    if (target !== "active_window") throw new Error("无效的截图范围。");

    const win = await this.getActiveWindow();
    if (!win?.hwnd || !win.bounds || win.bounds.width <= 0 || win.bounds.height <= 0) {
      throw new Error("找不到可截取的活动窗口。可显式选择整屏截图。");
    }
    const ratio = Math.min(1, 1920 / Math.max(win.bounds.width, win.bounds.height));
    const sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: {
        width: Math.max(1, Math.round(win.bounds.width * ratio)),
        height: Math.max(1, Math.round(win.bounds.height * ratio)),
      },
    });
    const hit = sources.find((source) => source.id.startsWith(`window:${win.hwnd}:`));
    if (!hit || hit.thumbnail.isEmpty()) {
      throw new Error("未能截取指定活动窗口。可显式选择整屏截图。");
    }
    const size = hit.thumbnail.getSize();
    return {
      png: hit.thumbnail.toPNG(), region: win.bounds, ...size,
      displayId: this.displayOfPoint(win.bounds),
    };
  }

  /** 截取主显示器，图源与坐标区域必须对应同一块屏幕。 */
  private async captureEntireScreen(): Promise<CaptureMeta> {
    const display = screen.getPrimaryDisplay();
    const origin = screen.dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y });
    const region = {
      ...origin,
      width: Math.round(display.bounds.width * display.scaleFactor),
      height: Math.round(display.bounds.height * display.scaleFactor),
    };
    const ratio = Math.min(1, 1920 / Math.max(region.width, region.height));
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.max(1, Math.round(region.width * ratio)),
        height: Math.max(1, Math.round(region.height * ratio)),
      },
    });
    const source = sources.find((item) => item.display_id === String(display.id));
    if (!source || source.thumbnail.isEmpty()) throw new Error("无法匹配主显示器的捕获源。");
    const size = source.thumbnail.getSize();
    safetyManager.audit("screenshot", { target: "entire_screen", size, displayId: String(display.id) });
    return { png: source.thumbnail.toPNG(), region, ...size, displayId: String(display.id) };
  }

  /** 窗口中心点落在哪块显示器 */
  private displayOfPoint(bounds: { x: number; y: number; width: number; height: number }): string {
    try {
      const cx = bounds.x + bounds.width / 2;
      const cy = bounds.y + bounds.height / 2;
      const hit = screen.getAllDisplays().find((d) => {
        const s = d.scaleFactor || 1;
        return (
          cx >= d.bounds.x * s &&
          cx <= (d.bounds.x + d.bounds.width) * s &&
          cy >= d.bounds.y * s &&
          cy <= (d.bounds.y + d.bounds.height) * s
        );
      });
      return String(hit?.id ?? screen.getPrimaryDisplay().id);
    } catch {
      return "0";
    }
  }

  /* ---------------- 活动窗口识别 ---------------- */

  async getActiveWindow(): Promise<ActiveWindowInfo | null> {
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class W {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder t, int c);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static string Run() {
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) {}
    IntPtr h = GetForegroundWindow();
    StringBuilder sb = new StringBuilder(512);
    GetWindowTextW(h, sb, sb.Capacity);
    int pid; GetWindowThreadProcessId(h, out pid);
    RECT r; GetWindowRect(h, out r);
    string pname = "";
    try { pname = System.Diagnostics.Process.GetProcessById(pid).ProcessName; } catch {}
    return h.ToInt64() + "|" + pname + "|" + r.L + "," + r.T + "," + (r.R-r.L) + "," + (r.B-r.T) + "|" + sb.ToString();
  }
}
"@
[W]::Run()
`;
    try {
      const out = await runPowerShell(ps);
      const [handle, processName = "", rect = "", ...titleParts] = out.split("|");
      const hwnd = Number(handle);
      if (!Number.isSafeInteger(hwnd) || !hwnd) return null;
      const title = titleParts.join("|");
      const nums = rect.split(",").map((n) => Number.parseInt(n, 10));
      const bounds =
        nums.length === 4 && nums.every((n) => Number.isFinite(n))
          ? { x: nums[0], y: nums[1], width: nums[2], height: nums[3] }
          : null;
      return { hwnd, title, processName, bounds };
    } catch (e) {
      logger.warn("[Vision] 获取活动窗口失败:", (e as Error).message);
      return null;
    }
  }

  /* ---------------- 视觉理解（独立 HTTP 通道） ------------------ */

  /**
   * 把截图交给视觉模型，得到文本描述与（可选的）目标定位。
   * 模型 ID 与端点均来自配置（可改）。注意：阶跃官方视觉模型**没有**
   * grounding/坐标接口，定位采用结构化文本约定（见 vision-target.ts），
   * 属于模型估算，执行前必须高亮 + 人工确认。
   */
  async understand(prompt: string, imagePng: Buffer, meta?: { width: number; height: number }): Promise<VisionResult> {
    const cfg = configManager.get();
    const effectiveKey = (cfg.visionApiKey && cfg.visionApiKey.trim()) || cfg.apiKey;
    if (!effectiveKey && !cfg.visionBaseUrl.includes("localhost") && !cfg.visionBaseUrl.includes("127.0.0.1")) {
      return { success: false, analysisText: "", errorMessage: "未配置 API Key，无法进行屏幕理解。请在设置中配置 API Key 或自定义视觉 Key。" };
    }

    const dataUrl = `data:image/png;base64,${imagePng.toString("base64")}`;
    const visionPrompt = meta
      ? `${prompt}\n\n【屏幕图像信息】图像尺寸 ${meta.width}x${meta.height} 像素（坐标原点在左上角）。\n${COORDINATE_CONTRACT(meta.width, meta.height)}`
      : prompt;

    const body = {
      model: cfg.visionModel,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: visionPrompt },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      // 关键：step-5-preview 等是**推理型**多模态模型，会先产出大量 reasoning
      // 再产出 content。max_tokens 太小会把预算全烧在思维链上，导致 content 为空串
      // （实测 1024 时返回 200 但正文为空）。这里给足 4096 确保正文能出来。
      max_tokens: 4096,
      stream: false,
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90_000);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (effectiveKey) {
        headers["Authorization"] = `Bearer ${effectiveKey}`;
      }
      const res = await fetch(cfg.visionBaseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await res.text();
      if (!res.ok) {
        const msg = `视觉接口返回 ${res.status}：${text.slice(0, 300)}`;
        logger.error(`[Vision] ${msg}`);
        safetyManager.audit("vision_call", { ok: false, status: res.status });
        return { success: false, analysisText: "", errorMessage: msg };
      }

      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { success: false, analysisText: "", errorMessage: "视觉接口返回非 JSON 内容" };
      }

      const choice = parsed?.choices?.[0];
      const rawContent = choice?.message?.content ?? choice?.text ?? "";
      let analysis = typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent ?? "");

      // 兜底：若正文为空（推理模型把 token 全用在思维链上），退而使用 reasoning 字段，
      // 至少让用户/模型拿到有效信息，而不是一片空白。
      if (!analysis.trim()) {
        const reasoning = choice?.message?.reasoning;
        if (typeof reasoning === "string" && reasoning.trim()) {
          logger.warn("[Vision] 正文为空，回退使用 reasoning 字段内容");
          analysis = reasoning;
        } else {
          const finish = choice?.finish_reason ?? "unknown";
          const usage = JSON.stringify(parsed?.usage ?? {});
          const msg = `视觉模型返回了空内容（finish_reason=${finish}, usage=${usage}）。可能是 max_tokens 过小或被内容审核拦截。`;
          logger.error(`[Vision] ${msg}`);
          safetyManager.audit("vision_call", { ok: false, emptyContent: true, finish });
          return { success: false, analysisText: "", errorMessage: msg };
        }
      }

      logger.info(`[Vision] 视觉理解成功，正文 ${analysis.length} 字`);
      safetyManager.audit("vision_call", { ok: true, promptLength: prompt.length });
      return {
        success: true,
        analysisText: analysis,
        previewDataUrl: dataUrl.length < 6_000_000 ? dataUrl : undefined,
      };
    } catch (e) {
      const isAbort = (e as Error).name === "AbortError";
      const msg = isAbort
        ? "视觉接口超时（90 秒未返回）。推理型视觉模型响应较慢，可改用更快的模型（如 step-3.7-flash）或减小截图尺寸。"
        : `视觉接口调用异常：${(e as Error).message}`;
      logger.error(`[Vision] ${msg}`);
      safetyManager.audit("vision_call", { ok: false, error: msg });
      return { success: false, analysisText: "", errorMessage: msg };
    } finally {
      clearTimeout(timeout);
    }
  }

  /** 截图 + 理解，一步到位（供工具调用使用），带回定位与 region 元数据 */
  async captureAndUnderstand(
    prompt: string,
    target: "entire_screen" | "active_window" = "active_window"
  ): Promise<VisionResult> {
    let meta: CaptureMeta;
    try {
      meta = await this.captureWithMeta(target);
    } catch (e) {
      return { success: false, analysisText: "", errorMessage: `截图失败：${(e as Error).message}` };
    }

    if (!isAuthorized("screen-capture")) return { success: false, analysisText: "", errorMessage: "屏幕录制授权已撤回。" };
    const r = await this.understand(prompt, meta.png, { width: meta.width, height: meta.height });
    if (r.success) {
      r.region = meta.region;
      r.imageSize = { width: meta.width, height: meta.height };
      // 解析模型给出的定位（图像像素空间）
      const t = parseVisionTarget(r.analysisText, meta.width, meta.height);
      if (t) {
        r.target = t;
        r.analysisText = stripTargetJson(r.analysisText);
      }
      if (!r.previewDataUrl) {
        r.previewDataUrl = `data:image/png;base64,${meta.png.toString("base64")}`;
      }
    }
    return r;
  }

  /** 保存调试截图到磁盘（供排查） */
  async saveDebugShot(png: Buffer, tag: string): Promise<string> {
    const dir = path.join(os.tmpdir(), "jarvis-shots");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, `${tag}-${Date.now()}.png`);
    fs.writeFileSync(p, png);
    return p;
  }
}

export const visionManager = new VisionManager();
