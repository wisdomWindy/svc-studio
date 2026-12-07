/**
 * M5 工具：run / status / cancel / report / projects。
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { planOnce } from './tools.js'
import { cancelRun, getRun, listRuns } from './jobs.js'
import { preflight, summarizeMissing } from './preflight.js'
import { runPipeline } from './run.js'

const JSON_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

/**
 * @param {{config: any, deps: any, runner?: any}} options
 */
export function buildRunTools({ config, deps, runner }) {
  return [
    {
      name: 'svc_autopilot_run',
      description: 'Execute an SVC Autopilot plan end to end (dataset, training, candidates, delivery).',
      parameters: {
        type: 'object',
        properties: {
          sources: { type: 'array', items: { type: 'string' }, minItems: 1 },
          target: { type: 'string' },
          goal: { type: 'string', enum: ['cover', 'dub', 'trial'] },
          preference: { type: 'string', enum: ['fast', 'balanced', 'best'] },
          planId: { type: 'string' },
        },
        required: ['sources'],
        additionalProperties: false,
      },
      output: JSON_OUTPUT,
      timeoutMs: 24 * 3600_000,
      isConcurrencySafe: false,
      async execute(args) {
        try {
          const plan = args.planId
            ? JSON.parse(await readFile(join(config.dataRoot, 'autopilot', args.planId, 'plan.json'), 'utf8'))
            : await planOnce(args, config, runner)
          if (plan.status === 'rejected') return { ok: false, status: 'rejected', rejection: plan.rejection }
          const pre = await preflight({ config, plan })
          if (!pre.ok) {
            return { ok: false, code: pre.code ?? 'AUT-1006', missing: summarizeMissing(pre.missing), repaired: pre.repaired, pretrain: pre.pretrain }
          }
          const runId = `r-${Date.now().toString(36)}`
          const workspace = join(config.dataRoot, 'autopilot', runId)
          return await runPipeline({ runId, sources: args.sources, target: args.target, plan, workspace, config, deps })
        } catch (error) {
          return { ok: false, code: error?.code ?? 'AUT-5000', message: error?.message ?? String(error) }
        }
      },
    },
    {
      name: 'svc_autopilot_status',
      description: 'Return the status of an SVC Autopilot run.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
        additionalProperties: false,
      },
      output: JSON_OUTPUT,
      timeoutMs: 10_000,
      isConcurrencySafe: true,
      async execute({ runId }) {
        const job = getRun(runId)
        return job ? { ok: true, job } : { ok: false, code: 'AUT-5003', message: '未知 runId' }
      },
    },
    {
      name: 'svc_autopilot_cancel',
      description: 'Request cancellation of a run; stops at the next stage boundary.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
        additionalProperties: false,
      },
      output: JSON_OUTPUT,
      timeoutMs: 10_000,
      isConcurrencySafe: false,
      async execute({ runId }) {
        const job = cancelRun(runId)
        return job ? { ok: true, job } : { ok: false, code: 'AUT-5003', message: '未知 runId' }
      },
    },
    {
      name: 'svc_autopilot_report',
      description: 'Read the decision and scoring report of a finished run.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
        additionalProperties: false,
      },
      output: JSON_OUTPUT,
      timeoutMs: 10_000,
      isConcurrencySafe: true,
      async execute({ runId }) {
        try {
          return {
            ok: true,
            report: JSON.parse(await readFile(join(config.dataRoot, 'autopilot', runId, 'report', 'report.json'), 'utf8')),
          }
        } catch {
          return { ok: false, code: 'AUT-5004', message: '报告不存在或未完成' }
        }
      },
    },
    {
      name: 'svc_autopilot_projects',
      description: 'List available autopilot plans and recent runs.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: JSON_OUTPUT,
      timeoutMs: 10_000,
      isConcurrencySafe: true,
      async execute() {
        const root = join(config.dataRoot, 'autopilot')
        let entries = []
        try {
          entries = await readdir(root, { withFileTypes: true })
        } catch {
          entries = []
        }
        return { ok: true, plans: entries.filter((entry) => entry.name.startsWith('p-')).map((entry) => entry.name), runs: listRuns() }
      },
    },
  ]
}
