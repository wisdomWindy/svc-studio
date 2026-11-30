// 清洗模型按需下载面板的数据层：把「下载 xx MB」映射成多步向导状态。
// 与 RuntimeGate 复用同一套 AutoSetupPanel 视觉语言。

import type { SetupStep, SetupStepState } from "@/components/AutoSetupPanel";

export const CLEAN_MODEL_LABELS: Record<string, string> = {
  dereverb: "正在下载「去混响」模型…（约 213 MB）",
  deharmony: "正在下载「去和声」模型…（约 121 MB）",
  denoise: "正在下载「降噪」模型…（约 121 MB）",
};

export const CLEAN_MODEL_SHORT: Record<string, string> = {
  dereverb: "去混响模型",
  deharmony: "去和声模型",
  denoise: "降噪模型",
};

export interface CleanProgress {
  /** 已下载的 MB 数（后端按 MB 上报） */
  step?: number;
  /** 本次下载总 MB 数 */
  total?: number;
  /** 当前正在下载的步骤 key（dereverb/deharmony/denoise） */
  model?: string;
}

/** 生成清洗模型下载的面板步骤。
 * installed 是后端确认已存在的步骤；current 来自进度事件。
 */
export function deriveCleanSteps(
  requested: string[],
  installed: string[],
  progress: CleanProgress | null,
): SetupStep[] {
  const current = progress?.model ?? null;
  return requested.map((key) => {
    let state: SetupStepState;
    if (installed.includes(key)) state = "done";
    else if (current === key) state = "active";
    else state = "queued";
    return { key, label: CLEAN_MODEL_LABELS[key] ?? CLEAN_MODEL_SHORT[key] ?? key, state };
  });
}

/** 整体百分比：已完成的模型 + 当前模型的下载比例，按步骤数平均。 */
export function deriveCleanPercent(
  requested: string[],
  installed: string[],
  progress: CleanProgress | null,
): number {
  if (!requested.length) return 0;
  const done = requested.filter((k) => installed.includes(k)).length;
  const fraction =
    progress?.total && progress.total > 0
      ? Math.max(0, Math.min(1, (progress.step ?? 0) / progress.total))
      : 0;
  const activeIndex = progress?.model ? requested.indexOf(progress.model) : -1;
  const before =
    activeIndex > 0
      ? requested.slice(0, activeIndex).filter((k) => !installed.includes(k)).length
      : 0;
  return Math.round(((done + before + fraction) / requested.length) * 100);
}
