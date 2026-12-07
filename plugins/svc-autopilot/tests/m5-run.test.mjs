/** 端到端编排与状态机的单元测试。 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildReport, renderMarkdown, runPipeline } from '../lib/run.js'
import { canStart, cancelRun, createRun, getRun, resetRuns, startRun } from '../lib/jobs.js'

const plan = {
  planId: 'p-test-0001',
  scenario: { name: 'cover' },
  weights: { ovrl: 1 },
  budget: { finalSteps: 4000 },
  decisions: [],
}

function deps(overrides = {}) {
  const ok = async () => ({ ok: true })
  return {
    runDataset: async () => ({ ok: true, degraded: [], qc: { summary: { blocking: 0 } } }),
    runTraining: async () => ({ ok: true, selection: 'best-mel', checkpoint: { step: 400 } }),
    runCandidates: async () => ({ ok: true, best: { id: 'c01' }, ranked: [{ id: 'c01', score: 0.9, metrics: {} }] }),
    runDelivery: async () => ({ ok: true, files: ['mixed.flac', 'mixed.wav'], vocalsMissing: false }),
    ...overrides,
  }
}

test('pipeline runs stages in order and writes a report', async () => {
  resetRuns()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-run-'))
  try {
    const order = []
    const fake = deps({
      runDataset: async () => {
        order.push('dataset')
        return { ok: true, degraded: [], qc: { summary: { blocking: 0 } } }
      },
      runTraining: async () => {
        order.push('train')
        return { ok: true, selection: 'best-mel', checkpoint: { step: 400 } }
      },
      runCandidates: async () => {
        order.push('inference')
        return { ok: true, best: { id: 'c01' }, ranked: [] }
      },
      runDelivery: async () => {
        order.push('delivery')
        return { ok: true, files: ['mixed.flac'], vocalsMissing: false }
      },
    })
    const result = await runPipeline({ runId: 'r-test-1', sources: ['/s'], plan, workspace: ws, config: {}, deps: fake })
    assert.equal(result.ok, true)
    assert.deepEqual(order, ['dataset', 'train', 'inference', 'delivery'])
    const report = JSON.parse(await readFile(result.reportPath, 'utf8'))
    assert.equal(report.schema, 'svc-autopilot/report@1')
    assert.equal(report.runId, 'r-test-1')
    assert.equal(getRun('r-test-1').status, 'succeeded')
    const md = await readFile(join(ws, 'report', 'report.md'), 'utf8')
    assert.ok(md.includes('# SVC Autopilot 报告 r-test-1'))
    assert.ok(md.includes('| dataset | ok |'))
  } finally {
    await rm(ws, { recursive: true, force: true })
    resetRuns()
  }
})

test('dataset failure returns its code and marks the run failed', async () => {
  resetRuns()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-run-'))
  try {
    const result = await runPipeline({
      runId: 'r-test-2',
      sources: ['/s'],
      plan,
      workspace: ws,
      config: {},
      deps: deps({ runDataset: async () => ({ ok: false, code: 'AUT-2004' }) }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-2004')
    assert.equal(getRun('r-test-2').status, 'failed')
  } finally {
    await rm(ws, { recursive: true, force: true })
    resetRuns()
  }
})

test('a second concurrent run is rejected', async () => {
  resetRuns()
  createRun('r-busy')
  startRun('r-busy')
  assert.equal(canStart(), false)
  const result = await runPipeline({ runId: 'r-x', sources: [], plan, workspace: '/tmp/x', config: {}, deps: deps() })
  assert.equal(result.code, 'AUT-5001')
  resetRuns()
})

test('cancel stops the pipeline at the next boundary', async () => {
  resetRuns()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-run-'))
  try {
    const result = await runPipeline({
      runId: 'r-cancel',
      sources: ['/s'],
      plan,
      workspace: ws,
      config: {},
      deps: deps({
        runDataset: async () => {
          cancelRun('r-cancel')
          return { ok: true, degraded: [], qc: { summary: { blocking: 0 } } }
        },
      }),
    })
    assert.equal(result.cancelled, true)
    assert.equal(getRun('r-cancel').status, 'cancelled')
  } finally {
    await rm(ws, { recursive: true, force: true })
    resetRuns()
  }
})

test('report includes decisions, scores and delivery', () => {
  const report = buildReport({
    runId: 'r1',
    plan,
    stages: [{ name: 'dataset', ok: true }],
    dataset: { degraded: [], qc: { summary: {} } },
    training: { selection: 'best-mel', checkpoint: { step: 1 } },
    inference: { best: { id: 'c01' }, ranked: [{ id: 'c01', score: 1, metrics: {} }], degraded: false },
    delivery: { files: ['mixed.flac'], vocalsMissing: true },
  })
  assert.equal(report.scenario.name, 'cover')
  assert.equal(report.delivery.vocalsMissing, true)
  assert.equal(report.inference.bestId, 'c01')
})

test('target reaches the candidate inference stage', async () => {
  resetRuns()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-run-'))
  try {
    let seenTarget = null
    const fake = deps({
      runCandidates: async ({ target }) => {
        seenTarget = target
        return { ok: true, best: { id: 'c01' }, ranked: [] }
      },
    })
    await runPipeline({
      runId: 'r-target',
      sources: ['/s'],
      target: '/t/song.wav',
      plan,
      workspace: ws,
      config: {},
      deps: fake,
    })
    assert.equal(seenTarget, '/t/song.wav')
  } finally {
    await rm(ws, { recursive: true, force: true })
    resetRuns()
  }
})

test('markdown report lists decisions, candidates and delivery', () => {
  const md = renderMarkdown(buildReport({
    runId: 'r2',
    plan,
    stages: [{ name: 'dataset', ok: true }],
    dataset: { degraded: [], qc: { summary: {} } },
    training: { selection: 'best-mel', checkpoint: { step: 400 } },
    inference: { best: { id: 'c01' }, ranked: [{ id: 'c01', score: 0.9, metrics: {} }], degraded: false },
    delivery: { files: ['mixed.flac', 'mixed.wav'], vocalsMissing: true },
  }))
  assert.ok(md.includes('| 候选 | 综合分 |'))
  assert.ok(md.includes('mixed.flac'))
  assert.ok(md.includes('人声轨缺失'))
})
