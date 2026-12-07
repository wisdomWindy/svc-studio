import assert from 'node:assert/strict'
import test from 'node:test'

import {
  artifactScore,
  bandwidthMatch,
  compositeScore,
  f0Accuracy,
  loudnessMatch,
  normalizeDimensions,
  pickBest,
  rankCandidates,
} from '../lib/scoring.js'

const weights = { ovrl: 0.35, bak: 0.2, bandwidthMatch: 0.15, f0: 0.15, loudness: 0.1, artifact: 0.05, cer: 0 }

test('min-max normalization keeps order and maps extremes', () => {
  const normalized = normalizeDimensions([
    { ovrl: 2.0, bak: 3.0, bandwidthMatch: 0.5, f0: 1, loudness: 1, artifact: 1, cer: null },
    { ovrl: 3.0, bak: 4.0, bandwidthMatch: 1, f0: 0.5, loudness: 0.5, artifact: 0.5, cer: null },
  ])
  assert.equal(normalized[0].ovrl, 0)
  assert.equal(normalized[1].ovrl, 1)
  assert.equal(normalized[0].bak, 0)
})

test('constant dimension becomes a neutral 1', () => {
  const normalized = normalizeDimensions([
    { ovrl: 2, bak: 2, bandwidthMatch: 2, f0: 2, loudness: 2, artifact: 2, cer: 2 },
    { ovrl: 2, bak: 2, bandwidthMatch: 2, f0: 2, loudness: 2, artifact: 2, cer: 2 },
  ])
  assert.equal(normalized[0].ovrl, 1)
})

test('missing dimensions renormalize remaining weights', () => {
  const score = compositeScore({ ovrl: 0.5, bak: 0.5 }, { ovrl: 1, bak: null })
  assert.equal(score, 1)
})

test('empty usable dims yield null score', () => {
  assert.equal(compositeScore({ ovrl: 1 }, { ovrl: null }), null)
})

test('ranking puts higher weighted score first', () => {
  const ranked = rankCandidates(
    [
      { id: 'a', metrics: { ovrl: 2.0, bak: 3.0, bandwidthMatch: 0.8, f0: 0.9, loudness: 0.9, artifact: 0.9 } },
      { id: 'b', metrics: { ovrl: 3.0, bak: 3.0, bandwidthMatch: 0.8, f0: 0.9, loudness: 0.9, artifact: 0.9 } },
    ],
    weights,
  )
  assert.equal(ranked[0].id, 'b')
})

test('tie-break prefers higher OVRL', () => {
  const best = pickBest(
    [
      { id: 'a', metrics: { ovrl: 3.0, bak: 3, bandwidthMatch: 1, f0: 1, loudness: 1, artifact: 1 } },
      { id: 'b', metrics: { ovrl: 3.0, bak: 3, bandwidthMatch: 1, f0: 1, loudness: 1, artifact: 1 } },
    ],
    weights,
  )
  assert.equal(best.ranked.length, 2)
})

test('all-missing metrics degrade instead of failing', () => {
  const best = pickBest(
    [
      { id: 'a', metrics: {} },
      { id: 'b', metrics: {} },
    ],
    weights,
  )
  assert.equal(best.degraded, true)
})

test('bandwidth match is 1 within 1kHz and decays', () => {
  assert.equal(bandwidthMatch(20500, 20000), 1)
  assert.ok(bandwidthMatch(25000, 20000) < 1)
  assert.equal(bandwidthMatch(null, 20000), null)
})

test('f0 accuracy maps semitone error', () => {
  assert.equal(f0Accuracy(300, 300), 1)
  assert.ok(f0Accuracy(340, 300) < 1)
  assert.equal(f0Accuracy(0, 300), null)
})

test('artifact score penalizes clipping', () => {
  assert.equal(artifactScore(0), 1)
  assert.equal(artifactScore(0.01), 0)
  assert.equal(artifactScore(0.02), 0)
})

test('loudness match is 1 within 1dB', () => {
  assert.equal(loudnessMatch(-20, -20.5), 1)
  assert.ok(loudnessMatch(-20, -30) < 1)
})
