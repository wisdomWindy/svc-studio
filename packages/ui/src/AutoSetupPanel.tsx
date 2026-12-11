/** 自动设置面板：四步安装向导（参考 Applio 的安装面板设计）。
 *
 * 视觉语言：
 * - 顶部一行：状态圆点 + 标题 + 右侧「N / 4 步骤」
 * - 一条整体进度条
 * - 四个步骤行：左侧序号（完成变✓）/ 标题（进行中带省略号）/ 右侧状态胶囊
 * - 胶囊三态：就绪（绿）/ 正在…（蓝，带跳动圆点）/ 已排队（灰）
 * - 底部一句说明
 *
 * 这里只负责呈现；阶段映射由 deriveSetupSteps 负责，方便单测。
 */

export type SetupStepState = "done" | "active" | "queued" | "error";

export interface SetupStep {
  key: string;
  label: string;
  state: SetupStepState;
}

export interface SetupPanelProps {
  /** 标题，默认「自动设置进行中」；全部完成后显示「自动设置完成」 */
  title?: string;
  steps: SetupStep[];
  /** 0–100 的整体进度 */
  percent: number;
  /** 进度条下的子状态文案，如「正在安装依赖…」 */
  caption?: string;
  note?: string;
  error?: string | null;
}

const STATE_LABEL: Record<SetupStepState, string> = {
  done: "就绪",
  active: "正在…",
  queued: "已排队",
  error: "失败",
};

const CHIP_CLASS: Record<SetupStepState, string> = {
  done: "border-ok/40 text-ok",
  active: "border-accent/50 text-accent",
  queued: "border-line text-muted",
  error: "border-danger/50 text-danger",
};

/** 把后端阶段映射成四步状态 + 整体百分比。 */
export function deriveSetupSteps(stage: string | null, percent = 0): {
  steps: SetupStep[];
  percent: number;
  caption: string;
  finished: boolean;
  failed: boolean;
} {
  const order: Array<{ key: string; label: string }> = [
    { key: "manifest", label: "正在获取安装清单…" },
    { key: "download", label: "正在下载运行时…" },
    { key: "extract", label: "正在校验并解压…" },
    { key: "verify", label: "正在验证安装…" },
  ];
  // 阶段 → 当前进行到第几步（0 基）
  const index =
    stage === "manifest" || stage === null
      ? 0
      : stage === "download"
        ? 1
        : stage === "extract"
          ? 2
          : stage === "verify" || stage === "done"
            ? 3
            : stage === "error"
              ? 0
              : 0;

  const steps: SetupStep[] = order.map((s, i) => ({
    ...s,
    state:
      stage === "done"
        ? "done"
        : stage === "error"
          ? i < index
            ? "done"
            : i === index
              ? "error"
              : "queued"
          : i < index
            ? "done"
            : i === index
              ? "active"
              : "queued",
  }));

  // 整体进度：清单 4%，下载占 4–80%，解压 80–96%，验证 96–100%
  let overall = 0;
  if (stage === "manifest" || stage === null) overall = 2;
  else if (stage === "download") overall = 4 + Math.max(0, Math.min(100, percent)) * 0.76;
  else if (stage === "extract") overall = 82;
  else if (stage === "verify") overall = 96;
  else if (stage === "done") overall = 100;
  else if (stage === "error") overall = 0;

  const active = steps.find((s) => s.state === "active");
  const failedStep = steps.find((s) => s.state === "error");
  return {
    steps,
    percent: Math.round(overall),
    caption:
      stage === "download" && percent > 0
        ? `正在下载运行时… ${Math.round(percent)}%`
        : stage === "done"
          ? "安装完成"
          : stage === "error"
            ? "安装失败"
            : (active?.label ?? steps[0]?.label ?? "正在准备…"),
    finished: stage === "done",
    failed: stage === "error" || (failedStep !== undefined && stage !== "done"),
  };
}

export function AutoSetupPanel({
  title,
  steps,
  percent,
  caption,
  note,
  error,
}: SetupPanelProps) {
  const finished = steps.every((s) => s.state === "done");
  const doneCount = steps.filter((s) => s.state === "done").length;
  const heading = title ?? (finished ? "自动设置完成" : "自动设置进行中");

  return (
    <div className="rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              finished ? "bg-ok" : "animate-pulse bg-accent"
            }`}
            aria-hidden
          />
          <span className="text-[13px] font-medium">{heading}</span>
        </div>
        <span className="text-[12px] tabular text-muted">
          {doneCount} / {steps.length} 步骤
        </span>
      </div>

      <div className="mt-2.5">
        <div className="text-[12px] text-muted">{caption}</div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded bg-line">
          <div
            className={`h-full rounded transition-all ${error ? "bg-danger" : finished ? "bg-ok" : "bg-accent"}`}
            style={{ width: `${Math.max(2, Math.min(100, percent))}%` }}
          />
        </div>
      </div>

      <ol className="mt-3 space-y-1.5">
        {steps.map((step, i) => {
          const running = step.state === "active";
          return (
            <li
              key={step.key}
              className={`flex items-center justify-between rounded-lg border px-3 py-2 ${
                running
                  ? "border-accent/40 bg-accent/5"
                  : step.state === "error"
                    ? "border-danger/40 bg-danger/5"
                    : "border-line bg-raised/30"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] ${
                    step.state === "done"
                      ? "bg-ok/15 text-ok"
                      : running
                        ? "bg-accent/15 text-accent"
                        : step.state === "error"
                          ? "bg-danger/15 text-danger"
                          : "border border-line text-muted"
                  }`}
                  aria-hidden
                >
                  {step.state === "done" ? "✓" : i + 1}
                </span>
                <span
                  className={`truncate text-[12px] ${
                    running ? "text-ink" : step.state === "done" ? "text-ink" : "text-muted"
                  }`}
                >
                  {step.label}
                </span>
              </div>
              <span
                className={`ml-2 shrink-0 rounded-full border px-2 py-0.5 text-[11px] ${CHIP_CLASS[step.state]}`}
              >
                {running && (
                  <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-accent align-middle" />
                )}
                {running ? "正在处理…" : STATE_LABEL[step.state]}
              </span>
            </li>
          );
        })}
      </ol>

      {error && (
        <p className="mt-2.5 whitespace-pre-wrap rounded-lg border border-danger/40 bg-danger/5 p-2 text-[12px] text-danger">
          {error}
        </p>
      )}
      {note && <p className="mt-2.5 text-[11px] leading-relaxed text-muted">{note}</p>}
    </div>
  );
}
