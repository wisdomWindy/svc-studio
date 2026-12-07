/**
 * 真实 worker 冒烟：暂存 → convert → slice → qc（不跑分离/清洗，避免下载与长耗时）。
 *
 * 用法：node scripts/smoke-dataset.mjs <python> <workerDir> <sourceDir> <workspace> [ffmpeg]
 */

import { runDataset } from '../lib/dataset.js'

const [python, workerDir, sourceDir, workspace, ffmpeg] = process.argv.slice(2)
if (!python || !workerDir || !sourceDir || !workspace) {
  console.error('usage: node scripts/smoke-dataset.mjs <python> <workerDir> <sourceDir> <workspace> [ffmpeg]')
  process.exit(2)
}

const plan = {
  stages: {
    dataset: { separate: false, cleanSteps: [], sliceSeconds: [5, 10] },
  },
}

const result = await runDataset({
  plan,
  sources: [sourceDir],
  workspace,
  config: {
    runtimePython: python,
    workerModule: workerDir,
    device: 'cpu',
    weights: 'off',
    workerEnv: ffmpeg ? { SVCSTUDIO_FFMPEG: ffmpeg } : {},
  },
  onStep: (event) => console.error(`[step] ${event.name} ok=${event.ok} ${event.durationMs}ms`),
})

console.log(
  JSON.stringify(
    {
      ok: result.ok,
      code: result.code,
      root: result.root,
      steps: result.steps.map((step) => ({ name: step.name, ok: step.ok, skipped: step.skipped ?? false })),
      degraded: result.degraded,
      qc: result.qc?.summary ?? null,
    },
    null,
    2,
  ),
)
