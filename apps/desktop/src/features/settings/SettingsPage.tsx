import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { PageHeader } from "@svc/ui/PageHeader";
import { ErrorNotice } from "@svc/ui/ErrorNotice";
import { Button } from "@svc/ui/ui/Button";
import { UpdateChecker } from "./UpdateChecker";
import { DonateDialog } from "./DonateDialog";
import { backend, type BootstrapInfo, type DoctorReport } from "@svc/core/backend";
import { isTauri } from "@svc/core/api";
import { listen } from "@tauri-apps/api/event";
import { toErrorText } from "@svc/core/errors";

const TONE: Record<string, string> = {
  pass: "text-ok",
  warn: "text-warn",
  fail: "text-danger",
};
const LABEL: Record<string, string> = { pass: "通过", warn: "警告", fail: "失败" };

/** 关闭窗口时的行为。值直接落到 settings 的 `close_behavior`，后端按它分流。 */
type CloseBehavior = "tray" | "quit";

const CLOSE_BEHAVIOR_OPTIONS: ReadonlyArray<{
  value: CloseBehavior;
  label: string;
  hint: string;
}> = [
  {
    value: "tray",
    label: "最小化到托盘",
    hint: "窗口收进托盘，训练与推理继续在后台跑；双击托盘图标可重新打开。",
  },
  {
    value: "quit",
    label: "直接退出",
    hint: "结束软件进程。有任务正在运行时，会先确认再退出并停止任务。",
  },
];

export function SettingsPage() {
  const [boot, setBoot] = useState<BootstrapInfo | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [closeBehavior, setCloseBehavior] = useState<CloseBehavior>("tray");
  const [closeBehaviorError, setCloseBehaviorError] = useState<string | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeNote, setRuntimeNote] = useState<string | null>(null);
  const [sepBusy, setSepBusy] = useState(false);
  const [sepNote, setSepNote] = useState<string | null>(null);
  const [sepMissing, setSepMissing] = useState(false);
  const [donateOpen, setDonateOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();

  // 分离模型随运行时下发；旧运行时升级后可能缺失，设置页给一个补下载入口
  useEffect(() => {
    if (!isTauri()) return;
    void backend
      .separatorModelsStatus()
      .then((s) => setSepMissing(!s.present))
      .catch(() => undefined);
  }, []);

  // 侧边栏「支持作者」带 donate=1 进来时自动弹窗
  // 下载任务在 Rust 侧后台跑；页面切回来时恢复进行中的状态，避免又显示「下载」按钮
  useEffect(() => {
    if (!isTauri()) return;
    void backend
      .runtimeInstallStatus()
      .then((s) => {
        if (s.running) {
          setRuntimeBusy(true);
          setRuntimeNote(`正在下载运行时… ${Math.round(s.percent ?? 0)}%`);
        } else if (s.stage === "error" && s.message) {
          setRuntimeNote(`运行时下载失败：${s.message}`);
        }
      })
      .catch(() => undefined);
    void backend
      .separatorInstallStatus()
      .then((s) => {
        if (s.running) {
          setSepBusy(true);
          const total = s.total ?? 0;
          setSepNote(
            total > 0
              ? `正在下载分离模型… ${Math.min(100, Math.round(((s.bytes ?? 0) / total) * 100))}%`
              : "正在下载分离模型…",
          );
        }
      })
      .catch(() => undefined);
  }, []);

  // 下载过程中切走页面也能收到进度；回到本页时继续显示
  useEffect(() => {
    if (!isTauri()) return;
    let unRuntime: (() => void) | undefined;
    let unSep: (() => void) | undefined;
    void listen<{ stage?: string; percent?: number; message?: string }>("runtime-progress", (event) => {
      const p = event.payload;
      if (p.stage === "done") {
        setRuntimeBusy(false);
        setRuntimeNote("运行时已更新（含分离模型）");
      } else if (p.stage === "error") {
        setRuntimeBusy(false);
        setRuntimeNote(`运行时下载失败：${p.message ?? "未知原因"}`);
      } else if (typeof p.percent === "number") {
        setRuntimeBusy(true);
        setRuntimeNote(`正在下载运行时… ${Math.round(p.percent)}%`);
      }
    }).then((fn) => {
      unRuntime = fn;
    });
    void listen<{ stage?: string; bytes?: number; total?: number; message?: string }>(
      "separator-progress",
      (event) => {
        const p = event.payload;
        if (p.stage === "done") {
          setSepBusy(false);
          setSepMissing(false);
          setSepNote("分离模型已就绪");
        } else if (p.stage === "error") {
          setSepBusy(false);
          setSepNote(`分离模型下载失败：${p.message ?? "未知原因"}`);
        } else if (p.total && p.total > 0) {
          setSepBusy(true);
          setSepNote(
            `正在下载分离模型… ${Math.min(100, Math.round(((p.bytes ?? 0) / p.total) * 100))}%`,
          );
        }
      },
    ).then((fn) => {
      unSep = fn;
    });
    return () => {
      unRuntime?.();
      unSep?.();
    };
  }, []);

  useEffect(() => {
    if (searchParams.get("donate") === "1") {
      setDonateOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete("donate");
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    void backend
      .bootstrap()
      .then(setBoot)
      .catch(() => setBoot(null));
    void backend
      .getSettings()
      .then((value) => {
        const stored = value.values.theme;
        if (stored === "light" || stored === "dark") setTheme(stored);
        // 关闭行为缺省 = 最小化到托盘（后端同样按缺省处理，这里只是展示副本）
        const storedClose = value.values.close_behavior;
        if (storedClose === "tray" || storedClose === "quit") setCloseBehavior(storedClose);
      })
      .catch(() => undefined);
  }, []);

  async function runDoctor() {
    setBusy(true);
    setError(null);
    try {
      setDoctor(await backend.doctorReport());
    } catch (e) {
      setError(toErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function exportDiagnostics() {
    setBusy(true);
    setError(null);
    try {
      const result = await backend.exportDiagnostics();
      setMessage(`诊断包已生成：${String(result.path ?? "")}`);
    } catch (e) {
      setError(toErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      await backend.setSetting("theme", next);
    } catch {
      /* 浏览器预览下忽略 */
    }
  }

  async function chooseCloseBehavior(next: CloseBehavior) {
    const previous = closeBehavior;
    setCloseBehavior(next);
    setCloseBehaviorError(null);
    try {
      await backend.setSetting("close_behavior", next);
    } catch {
      // 只在当前选择仍是这次的新值时才回滚，避免盖掉用户随后点的另一个选项
      setCloseBehavior((current) => (current === next ? previous : current));
      setCloseBehaviorError("关闭行为保存失败，已保持原设置。");
    }
  }

  const activeCloseBehavior = CLOSE_BEHAVIOR_OPTIONS.find(
    (option) => option.value === closeBehavior,
  );

  /** 重新下载运行时（清洗模型随内置于运行时，缺模型时用这个入口补齐）。 */
  async function redownloadRuntime() {
    if (!isTauri()) {
      setRuntimeNote("浏览器预览没有运行时安装能力。");
      return;
    }
    if (
      !window.confirm(
        "重新下载运行时（约 4.6GB，含分离模型）？\n\n会替换数据目录下的 runtime/，需要几分钟；训练/推理/预处理任务请先停掉。项目和数据集不受影响。",
      )
    ) {
      return;
    }
    setRuntimeBusy(true);
    setRuntimeNote("正在下载运行时…");
    try {
      await backend.installRuntimeFromRelease();
    } catch (e) {
      setRuntimeBusy(false);
      setRuntimeNote(`运行时下载失败：${toErrorText(e)}`);
    }
  }

  async function downloadSeparator() {
    if (!isTauri()) return;
    setSepBusy(true);
    setSepNote("正在下载分离模型…");
    try {
      await backend.installSeparatorModels();
    } catch (e) {
      setSepNote(`分离模型下载失败：${toErrorText(e)}`);
      setSepBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title="设置"
        description="环境状态、诊断包、外观与合规。默认零联网、零遥测。"
        actions={
          <div className="flex gap-2">
            <UpdateChecker />
            <Button disabled={busy} onClick={() => void runDoctor()}>
              {busy ? "检查中…" : "环境自检"}
            </Button>
            <Button disabled={busy} onClick={() => setDonateOpen(true)}>
              支持开发
            </Button>
            <Button disabled={busy} onClick={() => void exportDiagnostics()}>
              导出诊断包
            </Button>
          </div>
        }
      />

      {message && <p className="mb-2 text-[12px] text-ok">{message}</p>}
      {error && <ErrorNotice error={error} compact />}

      <div className="grid gap-3 lg:grid-cols-[1fr_1fr]">
        <div className="rounded-lg border border-line bg-surface p-3.5">
          <div className="text-[13px] font-medium">环境</div>
          <dl className="mt-2 space-y-1.5 text-[12px]">
            {[
              ["应用版本", boot?.appVersion ?? "—"],
              ["数据目录", boot?.dataRoot ?? "—"],
            ["项目目录", boot?.projectsRoot ?? "—"],
              ["数据库版本", boot ? String(boot.dbVersion) : "—"],
              ["运行时", boot?.runtimeVersion ?? "未就绪"],
              ["GPU", boot?.gpu ? `${boot.gpu.name} ${Math.round(boot.gpu.vramMb / 1024)}GB` : "未检测"],
              ["启动对账", boot ? `${boot.reconciledJobs} 个任务被标记中断` : "—"],
            ].map(([key, value]) => (
              <div key={key} className="flex justify-between gap-3">
                <dt className="shrink-0 text-muted">{key}</dt>
                <dd className="truncate tabular">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-3 flex items-center justify-between border-t border-line pt-2 text-[12px]">
            <span className="text-muted">主题</span>
            <Button size="sm" onClick={() => void toggleTheme()}>
              {theme === "dark" ? "切换到浅色" : "切换到深色"}
            </Button>
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2 text-[12px]">
            <span className="text-muted">运行时（含分离模型）</span>
            <Button size="sm" disabled={runtimeBusy} onClick={() => void redownloadRuntime()}>
              {runtimeBusy ? "下载中…" : "重新下载运行时（约 4.6GB）"}
            </Button>
          </div>
          {runtimeNote && <p className="mt-1 text-[11px] leading-relaxed text-muted">{runtimeNote}</p>}
          {sepMissing && (
            <div className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2 text-[12px]">
              <span className="text-warn">分离模型缺失（可单独补，约 1.0GB）</span>
              <Button size="sm" disabled={sepBusy} onClick={() => void downloadSeparator()}>
                {sepBusy ? "下载中…" : "补下载分离模型"}
              </Button>
            </div>
          )}
          {sepNote && <p className="mt-1 text-[11px] leading-relaxed text-muted">{sepNote}</p>}
        </div>

        <div className="rounded-lg border border-line bg-surface p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium">自检结果</span>
            {doctor && (
              <span className={doctor.summary.trainable ? "text-[12px] text-ok" : "text-[12px] text-danger"}>
                {doctor.summary.trainable ? "可训练" : "训练被阻断"}
              </span>
            )}
          </div>
          {!doctor && <p className="mt-2 text-[12px] text-muted">点上面的「环境自检」获取九项状态。</p>}
          {doctor && (
            <ul className="mt-2 space-y-1.5 text-[12px]">
              {doctor.items.map((item) => (
                <li key={item.id} className="flex gap-2">
                  <span className={`w-12 shrink-0 ${TONE[item.state]}`}>{LABEL[item.state]}</span>
                  <span className="min-w-0">
                    <span className="text-ink">{item.id}</span>
                    <span className="text-muted"> · {item.message}</span>
                    {item.state !== "pass" && item.fix && (
                      <span className="mt-0.5 block text-[11px] text-muted">修复：{item.fix}</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <section className="mt-3 rounded-lg border border-line bg-surface p-3.5">
        <div className="text-[13px] font-medium">窗口与退出</div>
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className="whitespace-nowrap text-[12px] text-muted">关闭窗口时</span>
          <fieldset className="min-w-0 shrink-0">
            <legend className="sr-only">关闭窗口时</legend>
            <div className="inline-flex rounded-md border border-line bg-raised p-0.5">
              {CLOSE_BEHAVIOR_OPTIONS.map((option) => (
                <label key={option.value} className="cursor-pointer">
                  <input
                    type="radio"
                    name="close-behavior"
                    value={option.value}
                    checked={closeBehavior === option.value}
                    onChange={() => void chooseCloseBehavior(option.value)}
                    className="peer sr-only"
                  />
                  <span className="inline-flex h-7 items-center rounded px-2.5 text-[12px] text-muted hover:text-ink peer-checked:bg-accent/15 peer-checked:text-ink peer-focus-visible:ring-2 peer-focus-visible:ring-accent/60">
                    {option.label}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted">{activeCloseBehavior?.hint}</p>
        {closeBehaviorError && (
          <p className="mt-1 text-[11px] text-danger">{closeBehaviorError}</p>
        )}
      </section>

      <p className="mt-3 text-[11px] leading-relaxed text-muted">
        本软件包含 so-vits-svc（AGPL-3.0）。源码与构建方式随安装包提供；不内置任何第三方模型权重；诊断包不包含音频、特征或权重。
      </p>
      <DonateDialog open={donateOpen} onClose={() => setDonateOpen(false)} />

    </>
  );
}
