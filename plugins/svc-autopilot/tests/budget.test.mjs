import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveBudget, deriveQualityFactor } from '../lib/budget.js'
import { analysis } from './helpers.mjs'

const base = { preference: 'balanced', maxHours: 8, secondsPerStep: 0.35 }

test('budget follows the 600 steps per minute formula', () => {
  const result = deriveBudget({ analysis: analysis({ aggregate: { effectiveMinutes: 10 } }), ...base })
  assert.equal(result.qualityFactor, 1)
  assert.equal(result.targetSteps, 6000)
})

test('quality factor rewards clean material and penalizes dull/clipped', () => {
  assert.ok(deriveQualityFactor(analysis({ aggregate: { dnsmos: { ovrl: 4, sig: 4, bak: 4 } } }).aggregate) > 1)
  assert.ok(
    deriveQualityFactor(
      analysis({ aggregate: { bandwidthLevel: 'dull', dnsmos: { ovrl: 2, sig: 2, bak: 2 } } }).aggregate,
    ) < 1,
  )
  assert.ok(
    deriveQualityFactor(analysis({ aggregate: { clipRatio: 0.02, silenceRatio: 0.5 } }).aggregate) < 1,
  )
})

test('quality factor stays inside 0.7..1.3', () => {
  const worst = deriveQualityFactor(
    analysis({ aggregate: { dnsmos: { ovrl: 1.5, sig: 1.5, bak: 1.5 }, bandwidthLevel: 'bad', clipRatio: 0.2, silenceRatio: 0.6 } }).aggregate,
  )
  assert.ok(worst >= 0.7 && worst <= 1.3)
})

test('fast preference caps the budget and marks capped', () => {
  const result = deriveBudget({
    analysis: analysis({ aggregate: { effectiveMinutes: 60 } }),
    preference: 'fast',
    maxHours: 8,
    secondsPerStep: 0.35,
  })
  assert.equal(result.preferenceCapHours, 2)
  assert.ok(result.capped)
  assert.ok(result.finalSteps < result.targetSteps)
})

test('estimated hours above maxHours is capped by maxHours', () => {
  const result = deriveBudget({
    analysis: analysis({ aggregate: { effectiveMinutes: 90 } }),
    preference: 'best',
    maxHours: 1,
    secondsPerStep: 1,
  })
  assert.equal(result.budgetHours, 1)
  assert.ok(result.capped)
})

test('degraded analysis propagates into budget', () => {
  const result = deriveBudget({ analysis: analysis({ degraded: true }), ...base })
  assert.equal(result.degraded, true)
})

test('minimum steps floor applies for tiny material', () => {
  const result = deriveBudget({ analysis: analysis({ aggregate: { effectiveMinutes: 0.5 } }), ...base })
  assert.equal(result.targetSteps, 4000)
})
