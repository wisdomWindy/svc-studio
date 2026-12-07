import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  assertSafePlanId,
  buildPlan,
  makePlanId,
  planDir,
  writePlanArtifacts,
} from '../lib/plan.js'
import { weightsFor } from '../lib/policy.js'
import { analysis, config } from './helpers.mjs'

const scenario = { name: 'cover', confidence: 'high', evidence: ['test'] }
const budget = { finalSteps: 6000 }

function makePlan(overrides = {}) {
  return buildPlan({
    analysis: analysis(),
    scenario,
    weights: weightsFor('cover', false),
    budget,
    stages: { dataset: {}, preprocess: {}, inference: {} },
    decisions: [{ stage: 'dataset', item: 'separate', value: true, basis: 'test', threshold: null }],
    config: config(),
    planId: makePlanId(),
    ...overrides,
  })
}

test('plan carries policy version and decisions', () => {
  const plan = makePlan()
  assert.equal(plan.schema, 'svc-autopilot/plan@1')
  assert.equal(plan.policyVersion, '1.0.0')
  assert.ok(plan.decisions.length > 0)
  assert.equal(plan.scenario.name, 'cover')
})

test('plan rejects weights that do not sum to 1', () => {
  assert.throws(() => makePlan({ weights: { ovrl: 0.5 } }), /权重和必须为 1/)
})

test('unsafe plan ids are rejected', () => {
  assert.throws(() => assertSafePlanId('../etc'), /非法 planId/)
  assert.throws(() => planDir('/tmp', '..'), /非法 planId/)
})

test('plan ids satisfy the safe pattern', () => {
  const id = makePlanId()
  assert.match(id, /^[A-Za-z0-9-]{8,64}$/)
  assert.equal(assertSafePlanId(id), undefined)
})

test('writePlanArtifacts writes both files atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const planId = makePlanId()
    const plan = makePlan({ planId })
    const written = await writePlanArtifacts({ dataRoot: root, planId, analysis: analysis(), plan })
    const storedPlan = JSON.parse(await readFile(written.planPath, 'utf8'))
    const storedAnalysis = JSON.parse(await readFile(written.analysisPath, 'utf8'))
    assert.equal(storedPlan.planId, planId)
    assert.equal(storedAnalysis.schema, 'svc-autopilot/analysis@1')
    assert.equal(written.dir, planDir(root, planId))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('writePlanArtifacts can write analysis only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const planId = makePlanId()
    const written = await writePlanArtifacts({ dataRoot: root, planId, analysis: analysis(), plan: null })
    assert.equal(JSON.parse(await readFile(written.analysisPath, 'utf8')).degraded, false)
    await assert.rejects(readFile(written.planPath, 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
