import assert from 'node:assert/strict'
import test from 'node:test'

import { evaluateGate } from '../lib/gate.js'
import { analysis } from './helpers.mjs'

test('healthy material passes', () => {
  assert.deepEqual(evaluateGate(analysis()), { status: 'pass' })
})

test('empty material is rejected as INSUFFICIENT_MATERIAL', () => {
  const result = evaluateGate(analysis({ aggregate: { totalSeconds: 0 } }))
  assert.equal(result.status, 'rejected')
  assert.equal(result.code, 'INSUFFICIENT_MATERIAL')
})

test('short effective duration is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { effectiveMinutes: 3 } }))
  assert.equal(result.code, 'INSUFFICIENT_MATERIAL')
  assert.equal(result.metric, 3)
})

test('boundary effective minutes passes', () => {
  assert.equal(evaluateGate(analysis({ aggregate: { effectiveMinutes: 5 } })).status, 'pass')
})

test('silence over 70% is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { silenceRatio: 0.9 } }))
  assert.equal(result.code, 'TOO_MUCH_SILENCE')
})

test('silence exactly 70% passes', () => {
  assert.equal(evaluateGate(analysis({ aggregate: { silenceRatio: 0.7 } })).status, 'pass')
})

test('clipping over 5% is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { clipRatio: 0.06 } }))
  assert.equal(result.code, 'SEVERE_CLIPPING')
})

test('no voice is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { voicedRatio: 0.01 } }))
  assert.equal(result.code, 'NO_VOICE_DETECTED')
})

test('dull bandwidth is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { bandwidthHz: 1500 } }))
  assert.equal(result.code, 'TOO_DULL')
})

test('low DNSMOS is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { dnsmos: { ovrl: 1.5, sig: 1.5, bak: 1.5 } } }))
  assert.equal(result.code, 'LOW_QUALITY')
})

test('mid DNSMOS with cleaning allowed passes', () => {
  const result = evaluateGate(
    analysis({ aggregate: { dnsmos: { ovrl: 2.0, sig: 2.0, bak: 2.0 }, cleaned: true } }),
  )
  assert.equal(result.status, 'pass')
})

test('mid DNSMOS without cleaning is rejected', () => {
  const result = evaluateGate(analysis({ aggregate: { dnsmos: { ovrl: 2.0, sig: 2.0, bak: 2.0 }, cleaned: false } }))
  assert.equal(result.code, 'LOW_QUALITY')
})

test('missing voiced ratio skips that rule', () => {
  const result = evaluateGate(analysis({ aggregate: { voicedRatio: null } }))
  assert.equal(result.status, 'pass')
})

test('missing bandwidth skips that rule', () => {
  const result = evaluateGate(analysis({ aggregate: { bandwidthHz: null } }))
  assert.equal(result.status, 'pass')
})
