/**
 * 端到端编排：plan → dataset → train → candidates → delivery → report。
 * 各阶段实现由 deps 注入，便于测试与替换。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { canStart, createRun, finishRun, isCancelled, setStage, startRun } from './jobs.js'

export const REPORT_SCHEMA = 'svc-autopilot/report@1'

/**
 * @param {{
 *   runId: string, sources: string[], target?: string, plan: any, workspace: string,
 *   config: any,
 *   deps: {
 *     runDataset: Function, runTraining: Function,
 *     runCandidates: Function, runDelivery: Function,
 *   },
 * }} options
 */
export async function runPipeline(options) {
  const { runId, sources, target, plan, workspace, config, deps } = options
  if (!canStart()) {
    return { ok: false, code: 'AUT-5001', message: '已有运行占用 GPU（单实例串行）' }
  }
  createRun(runId, { planId: plan.planId, workspace })
  startRun(runId)
  await mkdir(workspace, { recursive: true })

  const stages = []
  const record = (name, ok, extra = {}) => {
    stages.push({ name, ok, at: new Date().toISOString(), ...extra })
  }

  const checkCancel = () => {
    if (isCancelled(runId)) {
      finishRun(runId, 'cancelled')
      return true
    }
    return false
  }

  setStage(runId, 'dataset', 10)
  const dataset = await deps.runDataset({ runId, plan, sources, workspace, config })
  record('dataset', dataset.ok, { code: dataset.code ?? null, degraded: dataset.degraded ?? [] })
  if (checkCancel()) return { ok: false, code: 'AUT-5002', cancelled: true, stages }
  if (!dataset.ok) return fail(runId, stages, dataset.code ?? 'AUT-2004')

  setStage(runId, 'train', 40)
  const training = await deps.runTraining({ runId, plan, dataset, workspace, config })
  record('train', training.ok, { code: training.code ?? null })
  if (checkCancel()) return { ok: false, code: 'AUT-5002', cancelled: true, stages }
  if (!training.ok) return fail(runId, stages, training.code ?? 'AUT-3003')

  setStage(runId, 'inference', 70)
  const inference = await deps.runCandidates({ runId, plan, training, workspace, config, target, sources })
  record('inference', inference.ok, { code: inference.code ?? null })
  if (checkCancel()) return { ok: false, code: 'AUT-5002', cancelled: true, stages }
  if (!inference.ok) return fail(runId, stages, inference.code ?? 'AUT-4001')

  setStage(runId, 'delivery', 90)
  const delivery = await deps.runDelivery({ runId, plan, inference, workspace, config })
  record('delivery', delivery.ok, { code: delivery.code ?? null })
  if (!delivery.ok) return fail(runId, stages, delivery.code ?? 'AUT-4002')

  const report = buildReport({ runId, plan, stages, dataset, training, inference, delivery })
  const reportPath = await writeReport(workspace, report)
  finishRun(runId, 'succeeded')
  return { ok: true, runId, status: 'succeeded', stages, report, reportPath }
}

function fail(runId, stages, code) {
  finishRun(runId, 'failed', code)
  return { ok: false, code, stages }
}

export function buildReport({ runId, plan, stages, dataset, training, inference, delivery }) {
  return {
    schema: REPORT_SCHEMA,
    runId,
    planId: plan.planId,
    scenario: plan.scenario,
    weights: plan.weights,
    budget: plan.budget,
    decisions: plan.decisions,
    stages,
    dataset: { degraded: dataset.degraded ?? [], qc: dataset.qc?.summary ?? null },
    training: { selection: training.selection ?? null, checkpoint: training.checkpoint ?? null },
    inference: {
      bestId: inference.best?.id ?? null,
      ranked: (inference.ranked ?? []).map((item) => ({ id: item.id, score: item.score, metrics: item.metrics })),
      degraded: inference.degraded ?? false,
    },
    delivery: { files: delivery.files ?? [], vocalsMissing: delivery.vocalsMissing ?? false },
    createdAt: new Date().toISOString(),
  }
}

export async function writeReport(workspace, report) {
  const dir = join(workspace, 'report')
  await mkdir(dir, { recursive: true })
  const jsonPath = join(dir, 'report.json')
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  const mdPath = join(dir, 'report.md')
  await writeFile(mdPath, renderMarkdown(report), 'utf8')
  return jsonPath
}

/** 报告 Markdown：决策表 + 候选评分 + 交付（PRD §10） */
export function renderMarkdown(report) {
  const lines = []
  lines.push(`# SVC Autopilot 报告 ${report.runId}`, '')
  lines.push(`- 场景：${report.scenario?.name ?? '-'}（${report.scenario?.confidence ?? '-'}）`)
  lines.push(`- 计划：${report.planId}`)
  lines.push(`- 训练选中：${report.training?.selection ?? '-'}（step ${report.training?.checkpoint?.step ?? '-'}）`)
  lines.push(`- 降级：${report.inference?.degraded ? '是（指标不全，按可用维度评分）' : '否'}`, '')
  lines.push('## 决策', '', '| 阶段 | 项 | 值 | 依据 |', '| --- | --- | --- | --- |')
  for (const decision of report.decisions ?? []) {
    lines.push(`| ${decision.stage} | ${decision.item} | ${decision.value} | ${String(decision.basis).replaceAll('|', '/')} |`)
  }
  lines.push('', '## 阶段', '', '| 阶段 | 结果 |', '| --- | --- |')
  for (const stage of report.stages ?? []) lines.push(`| ${stage.name} | ${stage.ok ? 'ok' : 'failed'} |`)
  lines.push('', '## 候选评分', '', '| 候选 | 综合分 |', '| --- | --- |')
  for (const item of report.inference?.ranked ?? []) lines.push(`| ${item.id} | ${item.score ?? '-'} |`)
  lines.push('', '## 交付', '')
  for (const file of report.delivery?.files ?? []) lines.push(`- ${file}`)
  if (report.delivery?.vocalsMissing) lines.push('- 人声轨缺失：目标为纯人声或未启用分离')
  return `${lines.join('\n')}\n`
}
