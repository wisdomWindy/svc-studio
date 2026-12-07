import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { deliveryPlan, runDelivery } from '../lib/deliver.js'
import { candidateParams, inferArgv, runCandidates } from '../lib/inference.js'

const plan = {
  weights: { ovrl: 0.5, bak: 0.2, bandwidthMatch: 0.1, f0: 0.1, loudness: 0.05, artifact: 0.05, cer: 0 },
  stages: {
    inference: {
      separate: true,
      targetF0: 300,
      shallowDiffusion: false,
      trans: 0,
      candidateMatrix: [
        { noiseScale: 0.1, kStep: 100, clusterRatio: 0 },
        { noiseScale: 0.3, kStep: 200, clusterRatio: 0.5 },
      ],
    },
  },
}

const config = { runtimePython: 'python', workerModule: '.', workerEnv: {} }

test('candidate params carry plan values', () => {
  const params = candidateParams(plan, { noiseScale: 0.3, kStep: 200, clusterRatio: 0.5 })
  assert.equal(params.noiseScale, 0.3)
  assert.equal(params.kStep, 200)
  assert.equal(params.clusterInferRatio, 0.5)
  assert.equal(params.targetF0, 300)
  assert.equal(params.separateVocals, true)
})

test('infer argv includes all required flags and params json', () => {
  const argv = inferArgv({
    projectDir: '/p',
    modelPath: '/p/logs/44k/G_400.pth',
    configPath: '/p/configs/config.json',
    spk: 'spk',
    inputs: ['/t/song.wav'],
    candidate: { noiseScale: 0.1, kStep: 100, clusterRatio: 0, inference: plan.stages.inference },
    batchName: 'c01',
  })
  for (const flag of ['infer', '--project', '--model', '--config', '--params', '--spk', '--inputs', '--batch-name']) {
    assert.ok(argv.includes(flag), `missing ${flag}`)
  }
  const params = JSON.parse(argv[argv.indexOf('--params') + 1])
  assert.equal(params.noiseScale, 0.1)
})

test('runCandidates skips failed candidates and scores the rest', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  const candidatesRoot = join(ws, 'candidates')
  await mkdir(candidatesRoot, { recursive: true })
  try {
    const runner = async ({ args }) => {
      if (args[0] === 'infer') {
        const batch = args[args.indexOf('--batch-name') + 1]
        if (batch.startsWith('c02')) throw new Error('infer failed')
        const dir = join(candidatesRoot, batch)
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'report.json'), JSON.stringify({ peakDbfs: -20, clipRatio: 0, f0: { afterHz: 300, expectedHz: 300 } }))
        return { json: { ok: true } }
      }
      if (args[1] === 'mos') return { json: { summary: { medianOvrl: 3.2, medianBak: 3.0 } } }
      if (args[1] === 'bandwidth') return { json: { medianRolloffHz: 20050 } }
      return { json: {} }
    }
    const result = await runCandidates({
      plan,
      projectDir: '/p',
      modelPath: '/p/G.pth',
      configPath: '/p/config.json',
      spk: 'spk',
      inputs: ['/t/song.wav'],
      sourceHz: 20000,
      sourceDbfs: -20,
      workspace: ws,
      config,
      runner,
    })
    assert.equal(result.ok, true)
    assert.equal(result.results.filter((item) => item.skipped).length, 1)
    assert.equal(result.ranked.length, 1)
    const scores = JSON.parse(await readFile(result.scoresPath, 'utf8'))
    assert.equal(scores.candidates.length, 1)
    assert.equal(scores.failed.length, 1)
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('runCandidates fails when every candidate fails', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const result = await runCandidates({
      plan,
      projectDir: '/p',
      modelPath: '/p/G.pth',
      configPath: '/p/config.json',
      spk: 'spk',
      inputs: ['/t/song.wav'],
      workspace: ws,
      config,
      runner: async () => {
        throw new Error('boom')
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-4001')
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('delivery plan covers both formats and vocals', () => {
  const planBoth = deliveryPlan({ delivery: 'both' }, { hasVocals: true })
  assert.deepEqual(planBoth.files.map((file) => file.name).sort(), ['mixed.flac', 'mixed.wav', 'vocals.flac', 'vocals.wav'])
})

test('delivery plan explains missing vocals', () => {
  const planMix = deliveryPlan({ delivery: 'both' }, { hasVocals: false })
  assert.equal(planMix.vocalsMissing, true)
  assert.ok(planMix.vocalsMissingReason)
  assert.ok(!planMix.files.some((file) => file.name.startsWith('vocals')))
})

test('runDelivery converts every planned file', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const produced = []
    const result = await runDelivery({
      workspace: ws,
      config: { delivery: 'both' },
      mixedSource: '/tmp/mixed.wav',
      vocalsSource: '/tmp/vocals.wav',
      convert: async (_input, output, format, bitDepth) => {
        produced.push(`${format}:${bitDepth}:${output.split(/[\\/]/).pop()}`)
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.files.length, 4)
    assert.ok(produced.includes('flac:24:mixed.flac'))
    assert.ok(produced.includes('wav:16:vocals.wav'))
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})

test('conversion failure returns AUT-4002 and keeps produced files', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
  try {
    const result = await runDelivery({
      workspace: ws,
      config: { delivery: 'both' },
      mixedSource: '/tmp/mixed.wav',
      vocalsSource: '/tmp/vocals.wav',
      convert: async () => {
        throw new Error('ffmpeg missing')
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-4002')
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})
