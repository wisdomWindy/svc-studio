import { useEffect, useState } from "react";

/// 上游 preprocess_flist_config 支持的编码器（TINY 只有 vec768l12 底座）
const ENCODERS = ["vec768l12", "hubertsoft", "whisper-ppg", "vec256l9", "cnhubertlarge"] as const;
const F0_PREDICTORS = ["rmvpe", "crepe", "harvest", "dio", "pm", "fcpe"] as const;
import { PageHeader } from "@/components/PageHeader";
import { ErrorNotice } from "@/components/ErrorNotice";
import { Button } from "@/components/ui/Button";
import { backend } from "@/lib/backend";
import { useActiveProject } from "@/lib/store";
import { toErrorText } from "@/lib/errors";
import { useNavigate } from "react-router-dom";

interface Manifest {
  passed?: boolean;
  failedStep?: string | null;
  counts?: Record<string, number>;
  diffs?: Array<{ kind: string; expected: number; actual: number; missing: number }>;
  minClipSeconds?: number;
  configSha256?: string | null;
}

export function PreprocessPage() {
  const project = useActiveProject();
  const navigate = useNavigate();
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [assertion, setAssertion] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeJob, setActiveJob] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [useDiff, setUseDiff] = useState(false);
  // 预处理参数链路：编码器 / F0 / 响度嵌入 / TINY / 响度匹配 / 进程数
  const [encoder, setEncoder] = useState(project?.speechEncoder ?? "vec768l12");
  const [f0, setF0] = useState(project?.f0Predictor ?? "rmvpe");
  const [volAug, setVolAug] = useState(false);
  const [tiny, setTiny] = useState(false);
  const [loudnessMatch, setLoudnessMatch] = useState(false);
  const [numProcesses, setNumProcesses] = useState(1);
  useEffect(() => {
    if (project?.speechEncoder) setEncoder(project.speechEncoder);
    if (project?.f0Predictor) setF0(project.f0Predictor);
  }, [project?.id, project?.speechEncoder, project?.f0Predictor]);

  const [gate, setGate] = useState<{ trainable: boolean; blocking: string[] } | null>(null);
  const [qc, setQc] = useState<{ exists: boolean; passed: boolean; blocking: number } | null>(null);

  useEffect(() => {
    setQc(null);
    setManifest(null);
    setAssertion(null);
    if (!project) return;
    let cancelled = false;
    void backend
      .datasetQcVerdict(project.id)
      .then((value) => {
        if (!cancelled) setQc(value);
      })
      .catch(() => {
        if (!cancelled) setQc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id]);

  useEffect(() => {
    void backend
      .doctorCached()
      .then(setGate)
      .catch(() => setGate(null));
  }, []);

  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    void backend
      .preprocessManifest(project.id)
      .then((value) => {
        if (!cancelled) setManifest((value as Manifest) ?? null);
      })
      .catch(() => {
        if (!cancelled) setManifest(null);
      });
    return () => {
      cancelled = true;
    };
  }, [project?.id]);



  // 轮询当前是否有正在跑的预处理，用于显示「取消」
  useEffect(() => {
    const pid = project?.id;
    if (!pid) return;
    let cancelled = false;
    async function poll() {
      try {
        const jobs = await backend.listJobs(20);
        if (cancelled) return;
        const hit = jobs.find(
          (j) =>
            j.type === "preprocess" &&
            (j.status === "running" || j.status === "queued") &&
            (!j.projectId || j.projectId === pid),
        );
        setActiveJob(hit?.id ?? null);
      } catch {
        /* 忽略 */
      }
    }
    void poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [project?.id]);

  async function cancel() {
    if (!activeJob) return;
    setCancelling(true);
    setError(null);
    try {
      await backend.cancelJob(activeJob);
      setMessage("已取消预处理，worker 进程已终止");
      setActiveJob(null);
    } catch (e) {
      setError(toErrorText(e));
    } finally {
      setCancelling(false);
    }
  }

  async function start() {
    if (!project) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const job = await backend.preprocessStart(project.id, {
        useDiff,
        volAug: volAug || tiny,
        tiny,
        loudnessMatch,
        numProcesses,
        encoder,
        f0,
      });
      setMessage(`已提交任务 ${job}，可在「任务」页查看进度`);
    } catch (e) {
      setError(toErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    if (!project) return;
    setError(null);
    try {
      setAssertion(await backend.configAssert(project.id));
    } catch (e) {
      // 还没跑过预处理时没有 config.json，这属于正常空态，不该弹红色错误
      if (!manifest) {
        setMessage("还没有生成配置：先点「开始预处理」跑完三步，再检查配置。");
        return;
      }
      setError(toErrorText(e));
    }
  }

  if (!project) {
    return (
      <>
        <PageHeader title="预处理" description="先创建项目并完成 QC。" />
        <div className="rounded-lg border border-dashed border-line p-10 text-center text-[12px] text-muted">
          还没有项目
        </div>
      </>
    );
  }

  const counts = manifest?.counts ?? {};
  const diffs = manifest?.diffs ?? [];

  return (
    <>
      <PageHeader
        title="预处理"
        description="resample → preprocess_flist_config → preprocess_hubert_f0。三步按序执行，失败即停，重跑幂等。"
        actions={
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => void check()}>
              检查配置
            </Button>
            {!qc?.exists ? (
              <Button variant="primary" onClick={() => navigate("/dataset")}>
                先上传音频
              </Button>
            ) : qc?.passed === false ? (
              <Button variant="primary" onClick={() => navigate("/dataset")}>
                去修复数据集
              </Button>
            ) : (
              activeJob ? (
                <Button disabled={cancelling} onClick={() => void cancel()}>
                  {cancelling ? "取消中…" : "取消预处理"}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  disabled={busy || gate?.trainable === false}
                  onClick={() => void start()}
                >
                  {busy ? "提交中…" : "开始预处理"}
                </Button>
              )
            )}
          </div>
        }
        badge={<span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-muted">{project.name}</span>}
      />

      {qc && !qc.exists && (
        <div className="mb-2 rounded-lg border border-line bg-surface px-3 py-2 text-[12px] text-muted">
          数据集还是空的：先去「数据集」页上传原始音频，软件会自动分离人声、切片成 44.1k 单声道片段，
          QC 通过后就能开始预处理。
        </div>
      )}
      {qc?.exists && !qc.passed && (
        <div className="mb-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-[12px] text-warn">
          数据集 QC 未通过（{qc.blocking} 个阻断项），预处理被阻断；请先在「数据集」页修复。
        </div>
      )}
      {gate?.trainable === false && (
        <div className="mb-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-[12px] text-warn">
          环境自检未通过，预处理入口已禁用。阻断项：{gate.blocking.join("、") || "未知"}；请先在设置页修复并重新自检。
        </div>
      )}
      {message && <p className="mb-2 text-[12px] text-ok">{message}</p>}
      {error && <ErrorNotice error={error} compact />}

      <div className="grid gap-3 lg:grid-cols-[1.2fr_1fr]">
        <div className="rounded-lg border border-line bg-surface p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium">产物计数</span>
            <span className={`text-[12px] ${manifest?.passed ? "text-ok" : "text-warn"}`}>
              {manifest ? (manifest.passed ? "一致" : `${diffs.length} 项差异`) : "还没有 manifest"}
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-3 lg:grid-cols-5">
            {([
              ["wav", "音频"],
              ["soft", "特征"],
              ["f0", "F0"],
              ["spec", "频谱"],
              ["mel", "扩散数据"],
            ] as Array<[string, string]>).map(([key, label]) => (
              <div key={key} className="rounded border border-line/70 px-2 py-1.5">
                <div className="text-[11px] text-muted">{label}</div>
                <div className="tabular">{counts[key] ?? "—"}</div>
              </div>
            ))}
          </div>
          {diffs.length > 0 && (
            <ul className="mt-2 space-y-1 text-[12px] text-danger">
              {diffs.map((d) => (
                <li key={d.kind}>
                  {d.kind}：期望 {d.expected}，实际 {d.actual}，缺 {d.missing}
                </li>
              ))}
            </ul>
          )}
          {manifest && Number((counts as Record<string, unknown>).mel ?? 0) === 0 && (
            <p className="mt-2 text-[12px] text-warn">
              扩散数据未生成：勾选右侧「同时生成浅扩散产物（mel/vol）」后重新预处理，才能训练
              浅扩散模型。
            </p>
          )}
          {manifest?.failedStep && (
            <p className="mt-2 text-[12px] text-danger">失败步骤：{manifest.failedStep}</p>
          )}
          {manifest?.minClipSeconds != null && (
            <p className="mt-2 text-[11px] text-muted">最短切片：{manifest.minClipSeconds}s（扩散 duration 必须更小）</p>
          )}
        </div>

        <div className="rounded-lg border border-line bg-surface p-3.5">
          <div className="text-[13px] font-medium">选项</div>

          <div className="mt-2 grid grid-cols-2 gap-2 text-[12px]">
            <label className="block">
              <span className="text-muted">语音编码器</span>
              <select
                className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 text-[12px]"
                value={encoder}
                onChange={(e) => setEncoder(e.target.value)}
              >
                {ENCODERS.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-muted">F0 预测器</span>
              <select
                className="mt-1 w-full rounded border border-line bg-surface px-2 py-1 text-[12px]"
                value={f0}
                onChange={(e) => setF0(e.target.value)}
              >
                {F0_PREDICTORS.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="mt-2 flex items-center gap-2 text-[12px] text-muted">
            <input type="checkbox" checked={useDiff} onChange={(e) => setUseDiff(e.target.checked)} />
            同时生成浅扩散产物（mel/vol）
          </label>
          <label className="mt-1 flex items-center gap-2 text-[12px] text-muted">
            <input
              type="checkbox"
              checked={volAug}
              onChange={(e) => {
                setVolAug(e.target.checked);
                if (!e.target.checked) setTiny(false);
              }}
            />
            响度嵌入 / 音量增强（仅 vec768l12；TINY 必需）
          </label>
          <label className="mt-1 flex items-center gap-2 text-[12px] text-muted">
            <input
              type="checkbox"
              checked={tiny}
              onChange={(e) => {
                setTiny(e.target.checked);
                if (e.target.checked) setVolAug(true);
              }}
            />
            TINY 训练（可选，仅实时换声需要；勾选后自动打开响度嵌入）
          </label>
          {tiny && (
            <div className="mt-1.5 rounded border border-line/60 bg-canvas p-2 text-[11px] leading-relaxed text-muted">
              <p className="text-ink">TINY 开启后的完整路径</p>
              <ol className="mt-1 list-decimal space-y-0.5 pl-4">
                <li>先在这里勾选「TINY 训练」+「响度嵌入」，跑完预处理</li>
                <li>去训练页点「重新训练」（把旧 checkpoint 归档，logs 变空）</li>
                <li>再点开始训练 → 会自动种入 <code>tiny/vec768l12_vol_emb</code> 底座，从第 1 步微调</li>
              </ol>
              <p className="mt-1 text-warn">
                模型结构会变（filter_channels 768 → 512、上采样首层 512 → 400）：旧 checkpoint
                不能沿用，必须重新预处理 + 重新训练；推理时也要用配套的 config（模型卡会自动带）。
              </p>
            </div>
          )}
          <label className="mt-1 flex items-center gap-2 text-[12px] text-muted">
            <input
              type="checkbox"
              checked={loudnessMatch}
              onChange={(e) => setLoudnessMatch(e.target.checked)}
            />
            预处理时做响度匹配（默认跳过，交给切片后的 −20 dBFS 归一化）
          </label>
          <label className="mt-2 flex items-center gap-2 text-[12px] text-muted">
            <span>进程数</span>
            <input
              type="number"
              min={1}
              max={4}
              className="w-16 rounded border border-line bg-surface px-2 py-1 text-[12px] tabular"
              value={numProcesses}
              onChange={(e) =>
                setNumProcesses(Math.min(4, Math.max(1, Number(e.target.value) || 1)))
              }
            />
            <span className="text-[11px] text-faint">每个进程都会把编码器加载到 GPU，显存紧就留 1</span>
          </label>

          {tiny && encoder !== "vec768l12" && (
            <p className="mt-2 text-[11px] text-warn">
              TINY 的底座只有 vec768l12_vol_emb，编码器请选 vec768l12。
            </p>
          )}
          {assertion && (
            <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded border border-line/60 p-2 text-[11px] text-muted">
              {JSON.stringify(assertion, null, 2)}
            </pre>
          )}
        </div>
      </div>
    </>
  );
}
