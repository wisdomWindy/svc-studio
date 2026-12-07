import assert from 'node:assert/strict'
import test from 'node:test'

import { decideDataset, decideInference, decidePreprocess } from '../lib/decisions.js'
import { candidateMatrix, weightsFor, weightSum } from '../lib/policy.js'
import { analysis, config } from './helpers.mjs'

test('accompaniment turns separation on with engine fallback order', () => {
  const { stage } = decideDataset(analysis({ aggregate: { hasAccompaniment: true } }), { name: 'cover' }, config())
  assert.equal(stage.separate, true)
  assert.deepEqual(stage.engineOrder, ['roformer', 'mdx23c', 'demucs'])
})

test('cover slices 6-12s, others 4-8s', () => {
  assert.deepEqual(decideDataset(analysis(), { name: 'cover' }, config()).stage.sliceSeconds, [6, 12])
  assert.deepEqual(decideDataset(analysis(), { name: 'dub' }, config()).stage.sliceSeconds, [4, 8])
})

test('dull bandwidth adds dereverb and deharmony', () => {
  const { stage } = decideDataset(analysis({ aggregate: { bandwidthLevel: 'dull' } }), { name: 'cover' }, config())
  assert.deepEqual(stage.cleanSteps, ['dereverb', 'deharmony'])
})

test('low BAK adds denoise', () => {
  const { stage } = decideDataset(
    analysis({ aggregate: { dnsmos: { ovrl: 3, sig: 3, bak: 2.0 } } }),
    { name: 'cover' },
    config(),
  )
  assert.ok(stage.cleanSteps.includes('denoise'))
})

test('short material uses tiny base variant', () => {
  const { stage } = decidePreprocess(analysis({ aggregate: { effectiveMinutes: 12 } }), { name: 'cover' }, config())
  assert.equal(stage.tiny, true)
  assert.equal(stage.baseVariant, 'tiny/vec768l12_vol_emb')
})

test('cover enables vol_emb even without tiny', () => {
  const { stage } = decidePreprocess(analysis({ aggregate: { effectiveMinutes: 45 } }), { name: 'cover' }, config())
  assert.equal(stage.volEmb, true)
  assert.equal(stage.tiny, false)
  assert.equal(stage.baseVariant, 'vec768l12/vol_emb')
})

test('dub with small vram uses tiny even when long', () => {
  const { stage } = decidePreprocess(
    analysis({ aggregate: { effectiveMinutes: 45 } }),
    { name: 'dub' },
    config({ gpuVramGb: 6 }),
  )
  assert.equal(stage.tiny, true)
})

test('trial uses fcpe and tiny', () => {
  const { stage } = decidePreprocess(analysis(), { name: 'trial' }, config())
  assert.equal(stage.f0, 'fcpe')
  assert.equal(stage.tiny, true)
})

test('loudness match applies when dynamic range is wide', () => {
  const { stage } = decidePreprocess(analysis({ aggregate: { dynamicRangeDb: 20 } }), { name: 'dub' }, config())
  assert.equal(stage.loudnessMatch, true)
})

test('inference target F0 comes from material median', () => {
  const { stage } = decideInference(analysis({ aggregate: { f0MedianHz: 262.5 } }), { name: 'cover' }, config())
  assert.equal(stage.targetF0, 262.5)
})

test('candidate matrix respects maxCandidates', () => {
  const { stage } = decideInference(analysis(), { name: 'cover' }, config({ maxCandidates: 4 }))
  assert.equal(stage.candidateMatrix.length, 4)
  assert.equal(candidateMatrix(100).length, 18)
})

test('every scenario weight profile sums to 1', () => {
  for (const scenario of ['cover', 'dub', 'trial', 'generic']) {
    assert.equal(weightSum(weightsFor(scenario, false)), 1)
    assert.equal(weightSum(weightsFor(scenario, true)), 1)
  }
})

test('CER enabled shifts weight into cer', () => {
  const withCer = weightsFor('dub', true)
  const withoutCer = weightsFor('dub', false)
  assert.equal(withCer.cer, 0.15)
  assert.equal(withoutCer.cer, 0)
  assert.equal(withCer.ovrl, 0.3)
  assert.ok(withoutCer.ovrl > withCer.ovrl)
})
