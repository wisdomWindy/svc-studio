import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { datasetSteps, runDataset, stageSources } from '../lib/dataset.js'

function plan(overrides = {}) {
  return {
    stages: {
      dataset: {
        separate: true,
        cleanSteps: ['dereverb', 'deharmony'],
        sliceSeconds: [6, 12],
        ...overrides,
      },
    },
  }
}

function okRunner(calls = []) {
  return async ({ args }) => {
    calls.push(args)
    const name = args[1]
    if (name === 'qc') return { json: { summary: { blocking: 0, passed: true } } }
    return { json: { ok: true } }
  }
}

async function sampleSource() {
  const source = await mkdtemp(join(tmpdir(), 'svc-autopilot-src-'))
  await writeFile(join(source, 'a.wav'), 'RIFF....')
  await writeFile(join(source, 'b.wav'), 'RIFF....')
  return source
}

test('steps follow the spec order and flags', () => {
  const steps = datasetSteps(plan(), { device: 'cuda', weights: 'auto' }, '/ws/dataset')
  assert.deepEqual(
    steps.map((step) => step.name),
    ['ensure-models', 'separate', 'clean', 'convert', 'slice', 'qc'],
  )
  const slice = steps.find((step) => step.name === 'slice')
  assert.deepEqual(slice.argv, [
    'dataset',
    'slice',
    '--root',
    '/ws/dataset',
    '--min-seconds',
    '6',
    '--max-seconds',
    '12',
  ])
  const clean = steps.find((step) => step.name === 'clean')
  assert.ok(clean.argv.includes('dereverb,deharmony'))
})

test('no separation target skips separate', () => {
  const steps = datasetSteps(plan({ separate: false }), { device: 'cpu', weights: 'auto' }, '/ws/dataset')
  assert.ok(!steps.some((step) => step.name === 'separate'))
})

test('empty clean steps skip models and clean', () => {
  const steps = datasetSteps(plan({ cleanSteps: [] }), { weights: 'auto' }, '/ws/dataset')
  assert.deepEqual(
    steps.map((step) => step.name),
    ['separate', 'convert', 'slice', 'qc'],
  )
})

test('weights=off skips ensure-models', () => {
  const steps = datasetSteps(plan(), { weights: 'off' }, '/ws/dataset')
  assert.ok(!steps.some((step) => step.name === 'ensure-models'))
})

test('stageSources copies files and leaves the source untouched', async () => {
  const source = await sampleSource()
  const dest = await mkdtemp(join(tmpdir(), 'svc-autopilot-dst-'))
  try {
    const before = await readdir(source)
    const beforeStat = await stat(join(source, 'a.wav'))
    const copied = await stageSources([source], dest)
    assert.equal(copied, 2)
    assert.deepEqual((await readdir(dest)).sort(), before.sort())
    const afterStat = await stat(join(source, 'a.wav'))
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs)
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(dest, { recursive: true, force: true })
  }
})

test('successful run writes actions and qc', async () => {
  const source = await sampleSource()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const result = await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner: okRunner(),
    })
    assert.equal(result.ok, true)
    assert.ok(result.qc.summary.passed)
    const actions = JSON.parse(await readFile(result.actionsPath, 'utf8'))
    assert.equal(actions.schema, 'svc-autopilot/dataset-actions@1')
    assert.equal(actions.steps.length, 6)
    assert.ok(actions.steps.every((step) => step.ok))
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('ensure-models failure degrades but continues', async () => {
  const source = await sampleSource()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const runner = async ({ args }) => {
      if (args[1] === 'ensure-models') throw new Error('download failed')
      if (args[1] === 'qc') return { json: { summary: { blocking: 0 } } }
      return { json: { ok: true } }
    }
    const result = await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner,
    })
    assert.equal(result.ok, true)
    assert.ok(result.degraded.some((item) => item.step === 'ensure-models' && item.reason === 'weights-unavailable'))
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('separation failure degrades and continues', async () => {
  const source = await sampleSource()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const runner = async ({ args }) => {
      if (args[1] === 'separate') throw new Error('boom')
      if (args[1] === 'qc') return { json: { summary: { blocking: 0 } } }
      return { json: { ok: true } }
    }
    const result = await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner,
    })
    assert.equal(result.ok, true)
    assert.ok(result.degraded.some((item) => item.step === 'separate'))
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('slice failure aborts with AUT-2003', async () => {
  const source = await sampleSource()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const runner = async ({ args }) => {
      if (args[1] === 'slice') throw new Error('slice failed')
      if (args[1] === 'qc') return { json: { summary: { blocking: 0 } } }
      return { json: { ok: true } }
    }
    const result = await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-2003')
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('qc blocking fails the run', async () => {
  const source = await sampleSource()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const runner = async ({ args }) => {
      if (args[1] === 'qc') return { json: { summary: { blocking: 2 } } }
      return { json: { ok: true } }
    }
    const result = await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-2004')
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('resume skips steps already marked ok', async () => {
  const source = await sampleSource()
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const calls = []
    await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner: okRunner(calls),
    })
    const before = calls.length
    const result = await runDataset({
      plan: plan(),
      sources: [source],
      workspace: ws,
      config: { runtimePython: 'python', workerModule: '.', device: 'cuda', weights: 'auto' },
      runner: okRunner(calls),
      resume: true,
    })
    assert.equal(result.ok, true)
    assert.equal(calls.length, before, 'all steps were already done')
    assert.ok(result.steps.every((step) => step.skipped))
  } finally {
    await rm(source, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})
