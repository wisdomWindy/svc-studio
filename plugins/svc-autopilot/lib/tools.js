/**
 * 工具定义。M1 只交付 svc_autopilot_plan；其余工具在 M5 增加。
 */

import { normalizeAnalysis } from './analysis.js'
import { deriveBudget } from './budget.js'
import { decideDataset, decideInference, decidePreprocess } from './decisions.js'
import { evaluateGate } from './gate.js'
import { buildPlan, makePlanId, writePlanArtifacts } from './plan.js'
import { weightsFor } from './policy.js'
import { classifyScenario } from './scenario.js'
import { preflight, summarizeMissing } from './preflight.js'
import { runWorker, WorkerError } from './worker.js'

const JSON_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

/**
 * @param {{
 *   config: Record<string, any>,
 *   runner?: typeof runWorker,
 * }} deps
 */
export function buildTools({ config, runner = runWorker }) {
  return [
    {
      name: 'svc_autopilot_plan',
      description:
        'Analyze source audio and produce an SVC Autopilot plan (or reject unusable material with reasons). Does not train or infer.',
      parameters: {
        type: 'object',
        properties: {
          sources: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'Absolute paths of source audio files or their containing folder',
          },
          target: { type: 'string', description: 'Optional target song/line to convert' },
          goal: { type: 'string', enum: ['cover', 'dub', 'trial'], description: 'User intent; inferred when omitted' },
          preference: {
            type: 'string',
            enum: ['fast', 'balanced', 'best'],
            description: 'Training quality preference; defaults to config.qualityPreference',
          },
        },
        required: ['sources'],
        additionalProperties: false,
      },
      output: JSON_OUTPUT,
      timeoutMs: 180_000,
      isConcurrencySafe: true,
      async execute(args) {
        try {
          return await planOnce(args, config, runner)
        } catch (error) {
          const code = error?.code ?? 'AUT-1001'
          return { ok: false, code, message: error?.message ?? String(error) }
        }
      },
    },
  ]
}

/**
 * @param {{sources:string[], target?:string, goal?:string, preference?:string}} args
 * @param {Record<string, any>} config
 * @param {typeof runWorker} runner
 */
export async function planOnce(args, config, runner) {
  // 启动前检查：运行时/底模/ffmpeg 缺项时先尝试修复，修不好直接返回缺项清单
  const pre = await preflight({ config, runner })
  if (!pre.ok) {
    return {
      ok: false,
      code: pre.code ?? 'AUT-1006',
      message: '运行环境不完整，已尝试自动修复仍缺项',
      missing: summarizeMissing(pre.missing),
      repaired: pre.repaired,
    }
  }
  config = pre.config

  // 分析对象永远是**素材**目录；目标歌/台词不参与素材质量判定
  const root = resolveAnalysisRoot(args.sources)
  const call = (sub) =>
    runner({
      python: config.runtimePython,
      workerModule: config.workerModule,
      args: ['dataset', sub, '--root', root],
      timeoutMs: 120_000,
      env: config.workerEnv ?? {},
    })
  const optional = async (sub) => {
    try {
      return (await call(sub)).json
    } catch {
      return null
    }
  }

  const [qc, mos, bandwidth, singing] = await Promise.all([
    call('qc').then((result) => result.json),
    optional('mos'),
    optional('bandwidth'),
    optional('singing'),
  ])

  const analysis = normalizeAnalysis({
    qc,
    mos,
    bandwidth,
    singing,
    hasAccompaniment: Boolean(args.target),
    cleaned: Boolean(config.allowClean),
  })

  const gate = evaluateGate(analysis)
  const planId = makePlanId()
  if (gate.status === 'rejected') {
    const written = await writePlanArtifacts({ dataRoot: config.dataRoot, planId, analysis, plan: null })
    return {
      ok: true,
      status: 'rejected',
      planId,
      analysisPath: written.analysisPath,
      rejection: {
        code: gate.code,
        metric: gate.metric,
        threshold: gate.threshold,
        advice: gate.advice,
      },
      summary: summarize(analysis),
    }
  }

  const scenario = classifyScenario({
    goal: args.goal,
    text: args.text ?? '',
    hasTarget: Boolean(args.target),
    targetHasAccompaniment: Boolean(args.target),
    analysis,
  })
  const preference = args.preference ?? config.qualityPreference
  const weights = weightsFor(scenario.name, shouldUseCer(config))
  const budget = deriveBudget({
    analysis,
    preference,
    maxHours: config.maxHours,
    secondsPerStep: config.secondsPerStep,
  })
  const dataset = decideDataset(analysis, scenario, config)
  const preprocess = decidePreprocess(analysis, scenario, config)
  const inference = decideInference(analysis, scenario, config)

  const plan = buildPlan({
    analysis,
    scenario,
    weights,
    budget,
    stages: { dataset: dataset.stage, preprocess: preprocess.stage, inference: inference.stage },
    decisions: [...dataset.decisions, ...preprocess.decisions, ...inference.decisions],
    config,
    planId,
  })
  const written = await writePlanArtifacts({ dataRoot: config.dataRoot, planId, analysis, plan })
  return {
    ok: true,
    status: 'planned',
    planId,
    planPath: written.planPath,
    analysisPath: written.analysisPath,
    scenario,
    budget: {
      effectiveMinutes: budget.effectiveMinutes,
      finalSteps: budget.finalSteps,
      estimatedHours: budget.estimatedHours,
      capped: budget.capped,
    },
    stages: plan.stages,
    degraded: analysis.degraded,
    skippedRules: analysis.skippedRules,
    summary: summarize(analysis),
  }
}

function shouldUseCer(config) {
  // 'auto' 的收益判定属于 M4（需要候选与参考文本）；M1 只在显式开启时预留 CER 权重
  return config.whisper === 'on'
}

/** 分析目录：文件取其所在目录；目录原样使用 */
export function resolveAnalysisRoot(sources, target) {
  const first = target ?? sources[0]
  if (!first) throw new WorkerError('缺少 sources')
  const cleaned = first.replace(/[\\/]+$/, '')
  const lastSlash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  const looksLikeFile = /\.[A-Za-z0-9]{1,6}$/.test(cleaned)
  return looksLikeFile ? cleaned.slice(0, lastSlash) || '.' : cleaned
}

function summarize(analysis) {
  const agg = analysis.aggregate
  return {
    totalSeconds: agg.totalSeconds,
    effectiveMinutes: agg.effectiveMinutes,
    dnsmos: agg.dnsmos,
    bandwidthHz: agg.bandwidthHz,
    sustainedRatio: agg.sustainedRatio,
    hasAccompaniment: agg.hasAccompaniment,
    degraded: analysis.degraded,
  }
}
