import type { JobEvent } from "@/types";

/**
 * 事件面板只展示"人能读懂的一行"。
 *
 * 现场问题：worker 的 stderr 原样透传，torch/librosa 的多行告警（site-packages 路径、
 * 源码片段、FutureWarning）把面板刷满，用户看不到真正的进度。
 * 现在：
 * - Rust 侧已丢掉纯噪声行，并把 `[separate]` 这类自有标记升为 info；
 * - 这里默认隐藏 debug（可用开关打开），每条只显示一行，超长省略。
 */
export const EVENT_PREVIEW_CHARS = 160;

export interface SplitEvents {
  /** 默认应展示的事件（info/warn/error，或用户打开了 debug） */
  visible: JobEvent[];
  /** 被折叠的 debug 条数 */
  hiddenDebug: number;
}

export function isNoiseEvent(event: JobEvent): boolean {
  const text = (event.message ?? "").trim();
  if (!text) return true;
  if (/site-packages|\\runtime\\Lib\\|warnings\.warn|FutureWarning|UserWarning/.test(text)) {
    return true;
  }
  return /^[-=_*#]{3,}$/.test(text);
}

export function splitJobEvents(events: JobEvent[], showDebug: boolean): SplitEvents {
  const kept = events.filter((e) => !isNoiseEvent(e));
  if (showDebug) return { visible: kept, hiddenDebug: 0 };
  const visible = kept.filter((e) => e.level !== "debug");
  return { visible, hiddenDebug: kept.length - visible.length };
}

/** 单行预览：换行压成空格，超长加省略号。 */
export function previewText(message: string, limit = EVENT_PREVIEW_CHARS): string {
  const flat = (message ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}
