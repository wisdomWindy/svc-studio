import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { planOnce } from '../lib/tools.js'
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

test('analysis targets the source folder even when a target song is given', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const sourceDir = join(root, 'raw')
    const targetDir = join(root, 'song')
    const seen = []
    const runner = async ({ args }) => {
      if (args[0] === 'doctor') return { json: { items: [] } }
      seen.push(args[args.indexOf('--root') + 1])
      return { json: GOOD[args[1]] ?? {} }
    }
    await planOnce(
      { sources: [join(sourceDir, 'a.wav')], target: join(targetDir, 'song.wav') },
      config({ dataRoot: root }),
      runner,
    )
    assert.ok(seen.length >= 4)
    assert.ok(seen.every((dir) => dir === sourceDir), `unexpected roots: ${seen.join(',')}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('whisper=on reserves CER weight; auto does not', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-autopilot-'))
  try {
    const makePlan = async (whisper) => {
      const result = await planOnce(
        { sources: [join(root, 'a.wav')], goal: 'dub' },
        config({ dataRoot: root, whisper }),
        async ({ args }) => ({ json: GOOD[args[1]] ?? {} }),
      )
      const { readFile } = await import('node:fs/promises')
      return JSON.parse(await readFile(result.planPath, 'utf8'))
    }
    const autoPlan = await makePlan('auto')
    const onPlan = await makePlan('on')
    assert.equal(autoPlan.weights.cer, 0)
    assert.equal(onPlan.weights.cer, 0.15)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
