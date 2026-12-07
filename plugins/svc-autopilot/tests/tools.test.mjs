import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { planOnce, resolveAnalysisRoot } from '../lib/tools.js'
import { config } from './helpers.mjs'

const GOOD = {
  qc: {
    summary: { totalSeconds: 600 },
    metrics: { silenceRatio: 0.1, clippingRatio: 0.01, loudness: { p10: -20, p90: -12 } },
    files: [
      {
        relPath: 'a.wav',
        seconds: 600,
        sampleRate: 44100,
        channels: 1,
        silenceRatio: 0.1,
        clippingRatio: 0.01,
      },
    ],
  },
  mos: { summary: { medianOvrl: 3.2, medianSig: 3.2, medianBak: 3.0 } },
  bandwidth: { medianRolloffHz: 8000, verdict: { level: 'good' } },
  singing: { entries: [{ voicedRatio: 0.5, f0MedianHz: 300, sustainedRatio: 0.6 }] },
}

function mockRunner(table = GOOD, failing = new Set()) {
  return async ({ args }) => {
    const sub = args[1]
    if (failing.has(sub)) throw new Error(`mock failure: ${sub}`)
    return { json: table[sub] ?? {} }
  }
}

test('planned run writes analysis and plan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const result = await planOnce(
      { sources: [join(root, 'a.wav')], target: join(root, 'song.wav') },
      config({ dataRoot: root }),
      mockRunner(),
    )
    assert.equal(result.ok, true)
    assert.equal(result.status, 'planned')
    assert.equal(result.scenario.name, 'cover')
    const plan = JSON.parse(await readFile(result.planPath, 'utf8'))
    assert.equal(plan.stages.preprocess.encoder, 'vec768l12')
    assert.ok(plan.budget.finalSteps > 0)
    assert.equal(result.degraded, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unusable material is rejected and writes analysis only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const runner = mockRunner({
      ...GOOD,
      qc: {
        summary: { totalSeconds: 60 },
        metrics: { silenceRatio: 0.1, clippingRatio: 0 },
        files: [{ relPath: 'a.wav', seconds: 60, sampleRate: 44100, channels: 1, silenceRatio: 0.1, clippingRatio: 0 }],
      },
    })
    const result = await planOnce({ sources: [join(root, 'a.wav')] }, config({ dataRoot: root }), runner)
    assert.equal(result.status, 'rejected')
    assert.equal(result.rejection.code, 'INSUFFICIENT_MATERIAL')
    const analysis = JSON.parse(await readFile(result.analysisPath, 'utf8'))
    assert.equal(analysis.aggregate.totalSeconds, 60)
    await assert.rejects(readFile(join(root, 'autopilot', result.planId, 'plan.json'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('missing metrics degrade instead of failing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const result = await planOnce(
      { sources: [join(root, 'a.wav')] },
      config({ dataRoot: root }),
      mockRunner(GOOD, new Set(['mos'])),
    )
    assert.equal(result.status, 'planned')
    assert.equal(result.degraded, true)
    assert.ok(result.skippedRules.includes('LOW_QUALITY'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveAnalysisRoot uses the containing folder for files', () => {
  assert.equal(resolveAnalysisRoot(['/data/raw/a.wav']), '/data/raw')
  assert.equal(resolveAnalysisRoot(['/data/raw/']), '/data/raw')
  assert.equal(resolveAnalysisRoot(['C:\\audio\\song.m4a']), 'C:\\audio')
})
