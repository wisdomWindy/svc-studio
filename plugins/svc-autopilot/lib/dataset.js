/**
 * 数据集编排：暂存 → 权重 → 分离 → 清洗 → 转换 → 切片 → QC。
 *
 * 源目录只读：所有写操作发生在 workspace 的暂存副本上。
 */

import { cp, mkdir, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { runWorker } from './worker.js'

export const ACTIONS_SCHEMA = 'svc-autopilot/dataset-actions@1'

/**
 * 生成步骤与 argv（纯函数，便于测试）。
 * @param {{stages:{dataset:{separate:boolean, cleanSteps:string[], sliceSeconds:[number,number]}}}} plan
 * @param {{device?:string, weights?:string}} config
 * @param {string} root 暂存目录
 */
export function datasetSteps(plan, config, root) {
  const ds = plan.stages.dataset
  /** @type {Array<{name:string, argv:string[]}>} */
  const steps = []
  if (ds.cleanSteps.length > 0 && config.weights !== 'off') {
    steps.push({
      name: 'ensure-models',
      argv: ['dataset', 'ensure-models', '--root', root, '--steps', ds.cleanSteps.join(',') || 'dereverb'],
    })
  }
  if (ds.separate) {
    steps.push({ name: 'separate', argv: ['dataset', 'separate', '--root', root] })
  }
  if (ds.cleanSteps.length > 0) {
    steps.push({
      name: 'clean',
      argv: ['dataset', 'clean', '--root', root, '--steps', ds.cleanSteps.join(','), '--device', config.device ?? 'cuda'],
    })
  }
  steps.push({ name: 'convert', argv: ['dataset', 'convert', '--root', root] })
  const [minSeconds, maxSeconds] = ds.sliceSeconds
  steps.push({
    name: 'slice',
    argv: [
      'dataset',
      'slice',
      '--root',
      root,
      '--min-seconds',
      String(minSeconds),
      '--max-seconds',
      String(maxSeconds),
    ],
  })
  steps.push({ name: 'qc', argv: ['dataset', 'qc', '--root', root] })
  return steps
}

/** 暂存：复制源目录内容到 dest（跳过符号链接，避免穿越） */
export async function stageSources(sources, dest) {
  const roots = Array.isArray(sources) ? sources : [sources]
  await mkdir(dest, { recursive: true })
  let copied = 0
  for (const source of roots) {
    const entries = await readdir(source, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const from = join(source, entry.name)
      const to = join(dest, entry.name)
      await cp(from, to, { recursive: entry.isDirectory(), dereference: false })
      copied += 1
    }
  }
  return copied
}

/**
 * 执行数据集编排。
 * @param {{
 *   plan: any,
 *   sources: string[],
 *   workspace: string,
 *   config: any,
 *   runner?: typeof runWorker,
 *   resume?: boolean,
 *   onStep?: (event: {name:string, ok:boolean, durationMs:number}) => void,
 * }} options
 * @returns {Promise<{ok:boolean, code?:string, root:string, actionsPath?:string, qcPath?:string,
 *   steps:Array<{name:string,argv:string[],ok:boolean,durationMs:number,error?:string}>,
 *   degraded:Array<{step:string,reason:string}>, qc?:any}>}
 */
export async function runDataset(options) {
  const { plan, sources, workspace, config, runner = runWorker, resume = false, onStep } = options
  const root = join(workspace, 'dataset')
  const stageDir = join(workspace, 'stages', '01-dataset')
  await mkdir(stageDir, { recursive: true })

  const previous = resume ? await readActions(stageDir) : null
  const stagedFrom = rootsOf(sources)
  if (!previous) {
    await stageSources(sources, root)
  }

  /** @type {typeof options extends never ? never : any[]} */
  const steps = []
  const degraded = []
  const done = new Set(previous?.steps?.filter((step) => step.ok).map((step) => step.name) ?? [])
  let qc = null

  for (const step of datasetSteps(plan, config, root)) {
    if (done.has(step.name)) {
      steps.push({ ...step, ok: true, durationMs: 0, skipped: true })
      continue
    }
    const startedAt = Date.now()
    try {
      const result = await runner({
        python: config.runtimePython,
        workerModule: config.workerModule,
        args: step.argv,
        timeoutMs: stepTimeoutMs(step.name),
        env: config.workerEnv ?? {},
      })
      const durationMs = Date.now() - startedAt
      steps.push({ ...step, ok: true, durationMs })
      onStep?.({ name: step.name, ok: true, durationMs })
      if (step.name === 'qc') qc = result.json
    } catch (error) {
      const durationMs = Date.now() - startedAt
      steps.push({ ...step, ok: false, durationMs, error: error?.message ?? String(error) })
      onStep?.({ name: step.name, ok: false, durationMs })
      const action = failureAction(step.name, error)
      if (action === 'abort') {
        const actionsPath = await writeActions(stageDir, { steps, degraded, stagedFrom })
        return { ok: false, code: abortCode(step.name), root, actionsPath, steps, degraded }
      }
      degraded.push({ step: step.name, reason: action })
      if (step.name === 'ensure-models') {
        // 权重不可用：跳过清洗，但仍继续后续步骤
      }
    }
  }

  const actionsPath = await writeActions(stageDir, { steps, degraded, stagedFrom })
  const qcPath = await writeQc(stageDir, qc)

  const blocking = Number(qc?.summary?.blocking ?? 0)
  if (blocking > 0) {
    return { ok: false, code: 'AUT-2004', root, actionsPath, qcPath, steps, degraded, qc }
  }
  return { ok: true, root, actionsPath, qcPath, steps, degraded, qc }
}

function stepTimeoutMs(name) {
  if (name === 'ensure-models') return 30 * 60_000
  if (name === 'separate' || name === 'clean') return 60 * 60_000
  return 10 * 60_000
}

/** 失败处理：返回 'abort' 或降级原因 */
function failureAction(name, error) {
  if (name === 'slice') return 'abort'
  if (name === 'ensure-models') return 'weights-unavailable'
  if (name === 'separate') return 'separation-failed'
  if (name === 'clean') return 'cleaning-failed'
  if (name === 'convert') return 'convert-failed'
  return 'step-failed'
}

function abortCode(name) {
  return name === 'slice' ? 'AUT-2003' : 'AUT-2002'
}

async function writeActions(stageDir, { steps, degraded, stagedFrom }) {
  const path = join(stageDir, 'actions.json')
  await atomicJson(path, {
    schema: ACTIONS_SCHEMA,
    stagedFrom,
    steps,
    degraded,
    updatedAt: new Date().toISOString(),
  })
  return path
}

async function writeQc(stageDir, qc) {
  const path = join(stageDir, 'qc.json')
  await atomicJson(path, qc ?? { schema: 'svc-autopilot/qc@1', summary: { blocking: 0 }, note: 'qc not run' })
  return path
}

async function readActions(stageDir) {
  try {
    const text = await (await import('node:fs/promises')).readFile(join(stageDir, 'actions.json'), 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function atomicJson(path, value) {
  const tmp = `${path}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}

function rootsOf(sources) {
  return (Array.isArray(sources) ? sources : [sources]).map((path) => String(path))
}
