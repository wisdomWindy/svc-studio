/**
 * SVC Autopilot —— DSH Host 插件入口。
 * 只负责配置解析与工具注册；业务逻辑在 lib/ 内。
 */

import { homedir } from 'node:os'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { runDataset } from './lib/dataset.js'
import { runCandidates } from './lib/inference.js'
import { runDelivery } from './lib/deliver.js'
import { runTraining } from './lib/train.js'
import { convertWithFfmpeg } from './lib/convert.js'
import { DEFAULT_CONFIG } from './lib/policy.js'
import { buildTools } from './lib/tools.js'
import { buildRunTools } from './lib/tools-run.js'

export const name = 'svc-autopilot'
export const inject = ['tools']

export function resolveConfig(raw = {}) {
  const env = process.env
  const merged = { ...DEFAULT_CONFIG, ...raw }
  if (!merged.dataRoot) {
    merged.dataRoot = env.SVCSTUDIO_DATA_ROOT?.trim() || join(homedir(), '.svcstudio')
  }
  if (!merged.runtimePython) {
    merged.runtimePython =
      env.SVCSTUDIO_RUNTIME_PYTHON?.trim() ||
      env.SVCSTUDIO_RUNTIME?.trim() ||
      join(merged.dataRoot, 'runtime', 'python.exe')
  }
  if (!merged.workerModule) {
    merged.workerModule = env.SVCSTUDIO_WORKER_DIR?.trim() || join(merged.dataRoot, 'worker')
  }
  if (!merged.ffmpegPath) merged.ffmpegPath = env.SVCSTUDIO_FFMPEG?.trim() || 'ffmpeg'
  if (!merged.upstreamDir) merged.upstreamDir = env.SVCSTUDIO_UPSTREAM?.trim() || join(merged.dataRoot, 'upstream')
  if (!merged.pretrainDir) merged.pretrainDir = env.SVCSTUDIO_PRETRAIN?.trim() || join(merged.dataRoot, '..', 'resources', 'pretrain')
  if (merged.autoBootstrap === 'false' || merged.autoBootstrap === false) merged.autoBootstrap = false
  else merged.autoBootstrap = Boolean(merged.autoBootstrap)
  merged.maxCandidates = clampInt(merged.maxCandidates, 1, 12)
  merged.maxHours = clampNumber(merged.maxHours, 0.5, 24)
  merged.gpuVramGb = clampNumber(merged.gpuVramGb, 2, 80)
  merged.secondsPerStep = clampNumber(merged.secondsPerStep, 0.01, 5)
  if (!['fast', 'balanced', 'best'].includes(merged.qualityPreference)) merged.qualityPreference = 'balanced'
  if (!['auto', 'off', 'on'].includes(merged.whisper)) merged.whisper = 'auto'
  if (!['auto', 'off', 'on', 'ask'].includes(merged.weights)) merged.weights = 'auto'
  if (!['both', 'mix', 'vocals', 'flac', 'wav'].includes(merged.delivery)) merged.delivery = 'both'
  return merged
}

/** 端到端流水线依赖：各阶段实现 + 交付转换器 */
export function buildDeps(config) {
  const convert = convertWithFfmpeg(config.ffmpegPath)
  return {
    runDataset: ({ plan, sources, workspace }) => runDataset({ plan, sources, workspace, config }),
    runTraining: ({ plan, workspace }) =>
      runTraining({
        plan,
        projectDir: join(workspace, 'project'),
        upstreamDir: config.upstreamDir,
        workspace,
        config,
      }),
    runCandidates: async ({ plan, training, workspace, target }) => {
      const projectDir = join(workspace, 'project')
      const inputs = [target ?? config.inputTarget ?? config.inputs?.[0] ?? join(workspace, 'target.wav')]
      return runCandidates({
        plan,
        projectDir,
        modelPath: training.checkpoint.path,
        configPath: join(projectDir, 'configs', 'config.json'),
        spk: config.spk,
        inputs,
        sourceHz: config.sourceHz ?? null,
        sourceDbfs: config.sourceDbfs ?? null,
        workspace,
        config,
      })
    },
    runDelivery: async ({ plan, inference, workspace }) => {
      const bestDir = inference.best.dir
      const files = await readdir(bestDir).catch(() => [])
      const mixed = files.find((file) => file.endsWith('.wav')) ?? files[0]
      const vocals = files.find((file) => file.includes('vocals'))
      return runDelivery({
        workspace,
        config,
        mixedSource: join(bestDir, mixed),
        vocalsSource: vocals ? join(bestDir, vocals) : undefined,
        convert,
      })
    },
  }
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig || {})
  const deps = buildDeps(config)
  const tools = [...buildTools({ config }), ...buildRunTools({ config, deps })]
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `svc-autopilot: tool ${tool.name}`)
  }
  ctx.logger?.info?.(`svc-autopilot activated with ${tools.length} tools (dataRoot=${config.dataRoot})`)
}

function clampInt(value, lo, hi) {
  const num = Math.trunc(Number(value))
  if (!Number.isFinite(num)) return lo
  return Math.min(hi, Math.max(lo, num))
}

function clampNumber(value, lo, hi) {
  const num = Number(value)
  if (!Number.isFinite(num)) return lo
  return Math.min(hi, Math.max(lo, num))
}
