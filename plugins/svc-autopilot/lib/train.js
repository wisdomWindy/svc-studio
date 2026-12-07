/**
 * 训练编排：预处理 → 冒烟门禁 → 长训 → checkpoint 选择。
 * 只写 <workspace>/stages/03-train/。
 */

import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { runWorker } from './worker.js'

export const TRAIN_SCHEMA = 'svc-autopilot/train-result@1'
const MEL_INDEX = 3

/** 生成预处理 / 冒烟 / 长训三条命令 */
export function trainSteps(plan, projectDir, upstreamDir) {
  const pre = plan.stages.preprocess
  const preprocess = [
    'preprocess',
    '--project',
    projectDir,
    '--upstream',
    upstreamDir,
    '--encoder',
    pre.encoder,
    '--f0',
    pre.f0,
  ]
  if (pre.volEmb) preprocess.push('--vol-aug')
  if (pre.tiny) preprocess.push('--tiny')
  if (pre.loudnessMatch) preprocess.push('--loudness-match')

  const smoke = [
    'train',
    '--project',
    projectDir,
    '--upstream',
    upstreamDir,
    '--kind',
    'main',
    '--smoke',
    '--smoke-steps',
    '100',
  ]
  const main = ['train', '--project', projectDir, '--upstream', upstreamDir, '--kind', 'main']
  return [
    { name: 'preprocess', argv: preprocess },
    { name: 'smoke', argv: smoke },
    { name: 'main', argv: main },
  ]
}

/** 解析 train.log：`Losses: [d, g, fm, mel, kl], step: 200, lr: ...` */
export function parseTrainLog(text) {
  const pattern = /Losses:\s*\[([^\]]+)\],\s*step:\s*(\d+)/
  const records = []
  for (const line of String(text).split(/\r?\n/)) {
    const match = pattern.exec(line)
    if (!match) continue
    const values = match[1].split(',').map((value) => Number(value.trim()))
    if (values.length < 5 || values.some((value) => Number.isNaN(value))) continue
    records.push({ step: Number(match[2]), losses: values, mel: values[MEL_INDEX] })
  }
  return records.sort((a, b) => a.step - b.step)
}

/**
 * 选择 checkpoint：mel 最低；并列取步数更大；无有效记录返回 null。
 * @param {Array<{step:number,path?:string}>} candidates
 * @param {Array<{step:number,mel:number}>} records
 */
export function selectCheckpoint(candidates, records) {
  const valid = records.filter((record) => Number.isFinite(record.mel))
  if (valid.length === 0) return null
  const best = valid.reduce((winner, record) => {
    if (record.mel < winner.mel) return record
    if (record.mel === winner.mel && record.step > winner.step) return record
    return winner
  })
  const byStep = [...candidates].sort((a, b) => b.step - a.step)
  const exact = byStep.find((candidate) => candidate.step === best.step)
  const chosen = exact ?? byStep.find((candidate) => candidate.step <= best.step) ?? byStep[0]
  return chosen ? { ...chosen, mel: best.mel, selectedStep: best.step } : null
}

/**
 * 执行训练编排。
 * @param {{
 *   plan: any, projectDir: string, upstreamDir: string, workspace: string,
 *   config: any, runner?: typeof runWorker, onStep?: (event: any) => void,
 * }} options
 */
export async function runTraining(options) {
  const { plan, projectDir, upstreamDir, workspace, config, runner = runWorker, onStep } = options
  const stageDir = join(workspace, 'stages', '03-train')
  await mkdir(stageDir, { recursive: true })

  const steps = []
  const call = async (step, timeoutMs) => {
    const started = Date.now()
    try {
      const result = await runner({
        python: config.runtimePython,
        workerModule: config.workerModule,
        args: step.argv,
        timeoutMs,
        env: config.workerEnv ?? {},
      })
      const durationMs = Date.now() - started
      steps.push({ name: step.name, ok: true, durationMs })
      onStep?.({ name: step.name, ok: true, durationMs })
      return result.json
    } catch (error) {
      const durationMs = Date.now() - started
      steps.push({ name: step.name, ok: false, durationMs, error: error?.message ?? String(error) })
      onStep?.({ name: step.name, ok: false, durationMs })
      throw Object.assign(error, { step: step.name })
    }
  }

  const [preprocessStep, smokeStep, mainStep] = trainSteps(plan, projectDir, upstreamDir)

  try {
    await call(preprocessStep, 60 * 60_000)
  } catch {
    return finish(stageDir, { ok: false, code: 'AUT-3001', steps, checkpoint: null, budget: plan.budget })
  }

  try {
    await call(smokeStep, 30 * 60_000)
  } catch {
    return finish(stageDir, { ok: false, code: 'AUT-3002', steps, checkpoint: null, budget: plan.budget })
  }

  const mainTimeoutMs = Math.max(10 * 60_000, plan.budget.budgetHours * 3600 * 1000)
  try {
    await call(mainStep, mainTimeoutMs)
  } catch {
    return finish(stageDir, { ok: false, code: 'AUT-3005', steps, checkpoint: null, budget: plan.budget })
  }

  const candidates = await listCheckpoints(join(projectDir, 'logs', '44k'))
  if (candidates.length === 0) {
    return finish(stageDir, { ok: false, code: 'AUT-3003', steps, checkpoint: null, budget: plan.budget })
  }

  const logText = await readLog(join(projectDir, 'logs', '44k', 'train.log'))
  const records = parseTrainLog(logText)
  const selected = selectCheckpoint(candidates, records)
  const degraded = selected === null
  const checkpoint = selected ?? { ...candidates[candidates.length - 1], mel: null, selectedStep: null }
  return finish(stageDir, {
    ok: true,
    code: null,
    steps,
    checkpoint,
    budget: plan.budget,
    degraded,
    selection: degraded ? 'latest' : 'best-mel',
  })
}

async function finish(stageDir, payload) {
  const path = join(stageDir, 'result.json')
  const value = {
    schema: TRAIN_SCHEMA,
    ...payload,
    updatedAt: new Date().toISOString(),
  }
  const tmp = `${path}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
  return { ...value, resultPath: path }
}

async function listCheckpoints(dir) {
  try {
    const names = await readdir(dir)
    return names
      .filter((name) => /^G_\d+\.pth$/.test(name))
      .map((name) => ({ step: Number(name.slice(2, -4)), path: join(dir, name) }))
      .sort((a, b) => a.step - b.step)
  } catch {
    return []
  }
}

async function readLog(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}
