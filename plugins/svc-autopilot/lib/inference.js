/**
 * 候选推理与评分编排：逐个候选推理 → 采集指标 → 加权选优 → best/ + scores.json。
 */

import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  artifactScore,
  bandwidthMatch,
  f0Accuracy,
  loudnessMatch,
  pickBest,
} from './scoring.js'
import { runWorker } from './worker.js'

export const SCORES_SCHEMA = 'svc-autopilot/scores@1'

/** 候选 → infer params */
export function candidateParams(plan, candidate) {
  const inference = plan.stages.inference
  return {
    noiseScale: candidate.noiseScale,
    kStep: candidate.kStep,
    clusterInferRatio: candidate.clusterRatio,
    shallowDiffusion: Boolean(plan.stages.inference.shallowDiffusion),
    trans: plan.stages.inference.trans ?? 0,
    separateVocals: Boolean(inference.separate),
    autoPredictF0: true,
    targetF0: inference.targetF0,
  }
}

/** 候选 → infer 命令 */
export function inferArgv({ projectDir, modelPath, configPath, spk, inputs, candidate, batchName }) {
  return [
    'infer',
    '--project',
    projectDir,
    '--model',
    modelPath,
    '--config',
    configPath,
    '--spk',
    spk,
    '--inputs',
    ...inputs,
    '--batch-name',
    batchName,
    '--params',
    JSON.stringify(candidateParams({ stages: { inference: candidate.inference } }, candidate)),
  ]
}

/** 从候选目录采集指标（缺字段置 null，不抛错） */
export async function collectMetrics({ candidateDir, sourceHz, sourceDbfs, runner, config }) {
  const metrics = {
    ovrl: null,
    bak: null,
    bandwidthMatch: null,
    f0: null,
    loudness: null,
    artifact: null,
    cer: null,
  }
  const call = (args) =>
    runner({
      python: config.runtimePython,
      workerModule: config.workerModule,
      args,
      timeoutMs: 10 * 60_000,
      env: config.workerEnv ?? {},
    })
  try {
    const mos = (await call(['dataset', 'mos', '--root', candidateDir])).json
    metrics.ovrl = numberOr(mos?.summary?.medianOvrl, null)
    metrics.bak = numberOr(mos?.summary?.medianBak, null)
  } catch {
    // 指标缺失按 null 处理，评分时重归一化
  }
  try {
    const bandwidth = (await call(['dataset', 'bandwidth', '--root', candidateDir])).json
    metrics.bandwidthMatch = bandwidthMatch(numberOr(bandwidth?.medianRolloffHz, null), sourceHz)
  } catch {
    // ignore
  }
  const report = await readReport(join(candidateDir, 'report.json'))
  if (report) {
    metrics.f0 = f0Accuracy(numberOr(report?.f0?.afterHz, null), numberOr(report?.f0?.expectedHz, null))
    metrics.loudness = loudnessMatch(numberOr(report?.peakDbfs, null), sourceDbfs)
    metrics.artifact = artifactScore(numberOr(report?.clipRatio, null))
  }
  return metrics
}

/**
 * @param {{
 *   plan: any, projectDir: string, modelPath: string, configPath: string, spk: string,
 *   inputs: string[], sourceHz?: number, sourceDbfs?: number,
 *   workspace: string, config: any, runner?: typeof runWorker,
 * }} options
 */
export async function runCandidates(options) {
  const {
    plan, projectDir, modelPath, configPath, spk, inputs,
    sourceHz = null, sourceDbfs = null, workspace, config, runner = runWorker,
  } = options

  const candidatesRoot = join(workspace, 'candidates')
  const bestRoot = join(workspace, 'best')
  await mkdir(candidatesRoot, { recursive: true })

  const matrix = plan.stages.inference.candidateMatrix ?? []
  const results = []
  for (const [index, candidate] of matrix.entries()) {
    const id = `c${String(index + 1).padStart(2, '0')}`
    const batchName = `${id}-n${candidate.noiseScale}-k${candidate.kStep}-cl${candidate.clusterRatio}`
    const candidateDir = join(candidatesRoot, batchName)
    const argv = inferArgv({ projectDir, modelPath, configPath, spk, inputs, candidate: { ...candidate, inference: plan.stages.inference }, batchName })
    try {
      await runner({
        python: config.runtimePython,
        workerModule: config.workerModule,
        args: argv,
        timeoutMs: 30 * 60_000,
        env: config.workerEnv ?? {},
      })
    } catch {
      results.push({ id, batchName, candidate, metrics: {}, skipped: true })
      continue
    }
    const metrics = await collectMetrics({ candidateDir, sourceHz, sourceDbfs, runner, config })
    results.push({ id, batchName, candidate, dir: candidateDir, metrics })
  }

  const usable = results.filter((result) => !result.skipped)
  if (usable.length === 0) {
    return { ok: false, code: 'AUT-4001', results, scoresPath: null }
  }

  const { best, ranked, degraded } = pickBest(
    usable.map((result) => ({
      id: result.id,
      metrics: result.metrics,
      dir: result.dir,
      clipRatio: inferClip(result),
      durationSeconds: result.durationSeconds ?? 0,
    })),
    plan.weights,
  )

  await mkdir(bestRoot, { recursive: true })
  for (const file of await safeList(best.path ?? best.dir)) {
    await cp(join(best.dir, file), join(bestRoot, file), { recursive: true }).catch(() => {})
  }

  const scoresPath = await writeScores(workspace, {
    schema: SCORES_SCHEMA,
    weights: plan.weights,
    bestId: best.id,
    degraded,
    candidates: ranked.map((item) => ({
      id: item.id,
      score: item.score,
      normalized: item.normalized,
      metrics: item.metrics,
      dir: item.dir,
    })),
    failed: results.filter((result) => result.skipped).map((result) => ({ id: result.id, reason: 'inference-failed' })),
  })
  return { ok: true, best, ranked, degraded, scoresPath, results }
}

function inferClip(result) {
  return Number.isFinite(result.metrics?.artifact) ? 1 - result.metrics.artifact : null
}

async function writeScores(workspace, value) {
  const path = join(workspace, 'scores.json')
  const tmp = `${path}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
  return path
}

async function readReport(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

async function safeList(dir) {
  try {
    const { readdir } = await import('node:fs/promises')
    return await readdir(dir)
  } catch {
    return []
  }
}

function numberOr(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}
