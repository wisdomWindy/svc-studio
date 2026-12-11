import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { backend } from "@svc/core/backend";
import { Button } from "./ui/Button";
import { AutoSetupPanel, deriveSetupSteps } from "./AutoSetupPanel";
import { isTauri } from "@svc/core/api";
import { toErrorText } from "@svc/core/errors";

interface Status {
  ready: boolean;
  pythonPath: string | null;
  detectedPack: string | null;
}

interface SeparatorStatus {
  present: boolean;
  dir: string;
  bytes: number;
  missing: string[];
}

interface Progress {
  stage: string;
  percent: number;
  file?: string;
  message?: string;
  cause?: string;
  code?: string;
  pythonPath?: string | null;
}

interface SepProgress {
  stage: string;
  file?: string;
  bytes?: number;
  total?: number;
  message?: string;
}

type Phase = "loading" | "runtime" | "separator" | "done";

/**
 * 首次启动向导：
 * 1) 安装包不含 Python 运行时（约 3.5GB），先装运行时；
 * 2) 旧版运行时里没有分离模型（MDX23C / RoFormer），补齐约 1.0GB，否则分离会静默退回 Demucs。
 */
export function RuntimeGate({ onReady }: { onReady: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [sepStatus, setSepStatus] = useState<SeparatorStatus | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [busy, setBusy] = useState<"download" | "zip" | "separator" | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sepProgress, setSepProgress] = useState<SepProgress | null>(null);
  const [sepError, setSepError] = useState<string | null>(null);

  function finish() {
    setPhase("done");
    onReady();
  }

  async function afterRuntimeReady() {
    setBusy(null);
    try {
      const sep = await backend.separatorModelsStatus();
      setSepStatus(sep);
      if (sep.present) finish();
      else setPhase("separator");
    } catch {
      // 查询失败不阻塞启动：后面推理会走 Demucs 回退
      finish();
    }
  }

  useEffect(() => {
    if (!isTauri()) return;
    void backend
      .runtimeSetupStatus()
      .then((s) => {
        setStatus(s);
        if (!s.ready) {
          setPhase("runtime");
          return;
        }
        void afterRuntimeReady();
      })
      .catch(() => setPhase("runtime"));
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let unlistenSep: (() => void) | undefined;
    void listen<Progress>("runtime-progress", (event) => {
      const payload = event.payload;
      setProgress(payload);
      if (payload.stage === "done") {
        void afterRuntimeReady();
      } else if (payload.stage === "error") {
        setBusy(null);
        setError(
          `[${payload.code ?? "SVC-5001"}] ${payload.message ?? "下载失败"}${
            payload.cause ? `\n${payload.cause}` : ""
          }`,
        );
      }
    }).then((fn) => {
      unlisten = fn;
    });
    void listen<SepProgress>("separator-progress", (event) => {
      const payload = event.payload;
      setSepProgress(payload);
      if (payload.stage === "done") {
        setBusy(null);
        finish();
      } else if (payload.stage === "error") {
        setBusy(null);
        setSepError(payload.message ?? "分离模型下载失败");
      }
    }).then((fn) => {
      unlistenSep = fn;
    });
    return () => {
      unlisten?.();
      unlistenSep?.();
    };
  }, []);

  if (!isTauri() || phase === "loading" || phase === "done" || !status) return null;

  async function download() {
    setBusy("download");
    setError(null);
    setProgress({ stage: "manifest", percent: 0 });
    try {
      // 命令只负责启动，完成后由 runtime-progress(stage=done/error) 通知
      await backend.installRuntimeFromRelease();
    } catch (e) {
      setError(toErrorText(e));
      setBusy(null);
    }
  }

  async function downloadSeparator() {
    setBusy("separator");
    setSepError(null);
    setSepProgress({ stage: "downloading", bytes: 0 });
    try {
      await backend.installSeparatorModels();
    } catch (e) {
      setSepError(toErrorText(e));
      setBusy(null);
    }
  }

  async function installZip(path: string) {
    setBusy("zip");
    setError(null);
    try {
      const next = await backend.installRuntimeFromZip(path);
      if (next.ready) void afterRuntimeReady();
      else setError("解压完成但没有找到可用的 python.exe");
    } catch (e) {
      setError(toErrorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function pick() {
    try {
      const picked = await open({
        multiple: false,
        title: "选择运行时包 runtime-*.zip",
        filters: [{ name: "运行时包", extensions: ["zip"] }],
      });
      if (typeof picked === "string") await installZip(picked);
    } catch (e) {
      setError(toErrorText(e));
    }
  }

  const setup = deriveSetupSteps(
    error ? "error" : busy === "download" ? (progress?.stage ?? "manifest") : null,
    progress?.percent ?? 0,
  );

  const sepPercent =
    sepProgress?.total && sepProgress.total > 0
      ? Math.min(100, Math.round(((sepProgress.bytes ?? 0) / sepProgress.total) * 100))
      : 0;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/80 p-6">
      <div className="w-full max-w-[560px] rounded-xl border border-line bg-surface p-5">
        {phase === "runtime" ? (
          <>
            <h2 className="text-[15px] font-semibold">先安装内置运行时</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              安装包不含 Python 运行时（约 3.5GB）。点下面按钮自动下载并解压到数据目录，也可以手动选择已下载的 zip。
            </p>

            {busy === "download" || error ? (
              <div className="mt-3">
                <AutoSetupPanel
                  steps={setup.steps}
                  percent={setup.percent}
                  caption={setup.caption}
                  error={error}
                  note="请保持 SVC Studio 开启。根据网络连接和电脑性能，这可能需要几分钟；中断后可重试，已下载的分卷会复用。"
                />
                {error && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button variant="primary" disabled={!!busy} onClick={() => void download()}>
                      重试自动下载
                    </Button>
                    <Button disabled={!!busy} onClick={() => void pick()}>
                      选择本地 zip
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button variant="primary" disabled={!!busy} onClick={() => void download()}>
                  自动下载运行时（约 3.5GB）
                </Button>
                <Button disabled={!!busy} onClick={() => void pick()}>
                  {busy === "zip" ? "解压中…" : "选择本地 zip"}
                </Button>
              </div>
            )}

            {status.detectedPack && busy !== "download" && !error && (
              <div className="mt-3 rounded-lg border border-line bg-raised/40 p-2.5 text-[12px]">
                检测到本地包：
                <span className="ml-1 break-all text-ink">{status.detectedPack}</span>
                <div className="mt-2">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!!busy}
                    onClick={() => void installZip(status.detectedPack!)}
                  >
                    使用它安装
                  </Button>
                </div>
              </div>
            )}

            <p className="mt-3 text-[11px] text-muted">
              运行时会解压到数据目录下的 <code>runtime/</code>；训练、推理、预处理都只使用它，不会调用系统 Python。
            </p>
          </>
        ) : (
          <>
            <h2 className="text-[15px] font-semibold">补充分离模型</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-muted">
              运行时可用，但里面没有分离模型（MDX23C + BS-RoFormer，约 1.0GB）。
              不补的话推理会退回 Demucs，人声分离质量会明显下降。
            </p>

            {busy === "separator" || sepError ? (
              <div className="mt-3">
                <div className="rounded-lg border border-line bg-raised/40 p-3 text-[12px]">
                  <div className="flex items-center justify-between">
                    <span>{sepProgress?.file ?? "准备下载…"}</span>
                    <span className="text-muted">{sepPercent}%</span>
                  </div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
                    <div className="h-full bg-accent transition-all" style={{ width: `${sepPercent}%` }} />
                  </div>
                  {sepError && <p className="mt-2 text-danger">{sepError}</p>}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button variant="primary" disabled={!!busy} onClick={() => void downloadSeparator()}>
                    {busy ? "下载中…" : "重试下载"}
                  </Button>
                  <Button disabled={!!busy} onClick={finish}>
                    先跳过
                  </Button>
                </div>
              </div>
            ) : (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={() => void downloadSeparator()}>
                  下载分离模型（约 1.0GB）
                </Button>
                <Button onClick={finish}>跳过（用 Demucs，质量下降）</Button>
              </div>
            )}

            {sepStatus && sepStatus.missing.length > 0 && (
              <p className="mt-3 break-all text-[11px] text-muted">
                缺失：{sepStatus.missing.join("、")}
                <br />
                目标目录：<code>{sepStatus.dir}</code>
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
