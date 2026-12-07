import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyScenario } from '../lib/scenario.js'
import { analysis } from './helpers.mjs'

test('explicit cover goal wins with high confidence', () => {
  const result = classifyScenario({ goal: 'cover', hasTarget: true, analysis: analysis() })
  assert.equal(result.name, 'cover')
  assert.equal(result.confidence, 'high')
})

test('explicit trial goal wins', () => {
  const result = classifyScenario({ goal: 'trial', hasTarget: false, analysis: analysis() })
  assert.equal(result.name, 'trial')
})

test('target with accompaniment suggests cover', () => {
  const result = classifyScenario({
    hasTarget: true,
    targetHasAccompaniment: true,
    analysis: analysis({ aggregate: { sustainedRatio: 0.7, totalSeconds: 1800 } }),
  })
  assert.equal(result.name, 'cover')
  assert.equal(result.confidence, 'high')
})

test('speech material suggests dub', () => {
  const result = classifyScenario({
    hasTarget: false,
    analysis: analysis({ aggregate: { sustainedRatio: 0.2, totalSeconds: 1800 } }),
  })
  assert.equal(result.name, 'dub')
})

test('short material falls back toward trial', () => {
  const result = classifyScenario({
    hasTarget: false,
    analysis: analysis({ aggregate: { sustainedRatio: 0.45, totalSeconds: 240 } }),
  })
  assert.equal(result.name, 'trial')
})

test('conflicting signals fall back to generic with low confidence', () => {
  const result = classifyScenario({
    hasTarget: false,
    text: '配音 台词',
    analysis: analysis({ aggregate: { sustainedRatio: 0.55, totalSeconds: 1800 } }),
  })
  assert.equal(result.name, 'generic')
  assert.equal(result.confidence, 'low')
  assert.ok(result.evidence.some((line) => line.includes('回落通用档')))
})

test('no signals at all gives generic', () => {
  const result = classifyScenario({
    hasTarget: false,
    analysis: analysis({ aggregate: { sustainedRatio: null, totalSeconds: 1800 } }),
  })
  assert.equal(result.name, 'generic')
  assert.equal(result.confidence, 'low')
})
