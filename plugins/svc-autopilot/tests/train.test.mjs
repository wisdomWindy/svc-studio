import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseTrainLog, runTraining, selectCheckpoint, trainSteps } from '../lib/train.js'

const plan = {
  budget: { budgetHours: 1 },
  stages: {
    preprocess: { encoder: 'vec768l12', f0: 'rmvpe', volEmb: true, tiny: true, loudnessMatch: false },
  },
}

test('trainSteps builds preprocess, smoke and main commands', () => {
  const steps = trainSteps(plan, '/p', '/u')
  assert.deepEqual(steps.map((step) => step.name), ['preprocess', 'smoke', 'main'])
  assert.deepEqual(steps[0].argv.slice(0, 6), ['preprocess', '--project', '/p', '--upstream', '/u', '--encoder'])
  assert.ok(steps[0].argv.includes('--vol-aug'))
  assert.ok(steps[0].argv.includes('--tiny'))
  assert.ok(!steps[0].argv.includes('--loudness-match'))
  assert.ok(steps[1].argv.includes('--smoke'))
  assert.ok(steps[2].argv.includes('main'))
})

test('parseTrainLog reads Losses lines and ignores bad ones', () => {
  const text = [
    'Losses: [2.4, 2.5, 6.6, 21.0, 1.1], step: 200, lr: 0.0001',
    'noise line',
    'Losses: [2.3, 2.6, 6.5, 20.5, 0.9], step: 400, lr: 0.0001',
    'Losses: [bad], step: 600',
  ].join('\n')
  const records = parseTrainLog(text)
  assert.equal(records.length, 2)
  assert.deepEqual(records.map((record) => record.step), [200, 400])
  assert.equal(records[1].mel, 20.5)
})

test('selectCheckpoint picks the lowest mel and maps to a real file', () => {
  const candidates = [
    { step: 200, path: 'G_200.pth' },
    { step: 400, path: 'G_400.pth' },
    { step: 600, path: 'G_600.pth' },
  ]
  const records = [
    { step: 200, mel: 21.0 },
    { step: 400, mel: 20.2 },
    { step: 600, mel: 20.8 },
  ]
  const chosen = selectCheckpoint(candidates, records)
  assert.equal(chosen.step, 400)
  assert.equal(chosen.mel, 20.2)
})

test('selectCheckpoint breaks ties toward the larger step', () => {
  const candidates = [
    { step: 200, path: 'a' },
    { step: 400, path: 'b' },
  ]
  const chosen = selectCheckpoint(candidates, [
    { step: 200, mel: 20 },
    { step: 400, mel: 20 },
  ])
  assert.equal(chosen.step, 400)
})

test('selectCheckpoint returns null when all mel values are invalid', () => {
  const chosen = selectCheckpoint([{ step: 200 }], [{ step: 200, mel: Number.NaN }])
  assert.equal(chosen, null)
})

test('selectCheckpoint falls back to the nearest earlier checkpoint', () => {
  const chosen = selectCheckpoint([{ step: 200, path: 'a' }], [{ step: 400, mel: 1 }])
  assert.equal(chosen.step, 200)
})

async function projectWithCheckpoints(steps) {
  const project = await mkdtemp(join(tmpdir(), 'svc-autopilot-proj-'))
  const logs = join(project, 'logs', '44k')
  await mkdir(logs, { recursive: true })
  for (const step of steps) await writeFile(join(logs, `G_${step}.pth`), 'ckpt')
  return { project, logs }
}

async function workspaceDir() {
  return mkdtemp(join(tmpdir(), 'svc-autopilot-ws-'))
}

const baseConfig = { runtimePython: 'python', workerModule: '.', workerEnv: {} }

test('successful training selects the best checkpoint', async () => {
  const { project, logs } = await projectWithCheckpoints([200, 400])
  const ws = await workspaceDir()
  try {
    await writeFile(
      join(logs, 'train.log'),
      'Losses: [2.4, 2.5, 6.6, 21.0, 1.1], step: 200\nLosses: [2.3, 2.6, 6.5, 20.5, 0.9], step: 400\n',
    )
    const result = await runTraining({
      plan,
      projectDir: project,
      upstreamDir: '/u',
      workspace: ws,
      config: baseConfig,
      runner: async () => ({ json: { ok: true } }),
    })
    assert.equal(result.ok, true)
    assert.equal(result.selection, 'best-mel')
    assert.equal(result.checkpoint.step, 400)
  } finally {
    await rm(project, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('missing train.log degrades to latest checkpoint', async () => {
  const { project } = await projectWithCheckpoints([200, 400])
  const ws = await workspaceDir()
  try {
    const result = await runTraining({
      plan,
      projectDir: project,
      upstreamDir: '/u',
      workspace: ws,
      config: baseConfig,
      runner: async () => ({ json: { ok: true } }),
    })
    assert.equal(result.ok, true)
    assert.equal(result.selection, 'latest')
    assert.equal(result.degraded, true)
    assert.equal(result.checkpoint.step, 400)
  } finally {
    await rm(project, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('preprocess failure aborts with AUT-3001', async () => {
  const project = await mkdtemp(join(tmpdir(), 'svc-autopilot-proj-'))
  const ws = await workspaceDir()
  try {
    const result = await runTraining({
      plan,
      projectDir: project,
      upstreamDir: '/u',
      workspace: ws,
      config: baseConfig,
      runner: async () => {
        throw new Error('boom')
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-3001')
  } finally {
    await rm(project, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('smoke failure aborts with AUT-3002', async () => {
  const project = await mkdtemp(join(tmpdir(), 'svc-autopilot-proj-'))
  const ws = await workspaceDir()
  let calls = 0
  try {
    const result = await runTraining({
      plan,
      projectDir: project,
      upstreamDir: '/u',
      workspace: ws,
      config: baseConfig,
      runner: async () => {
        calls += 1
        if (calls === 2) throw new Error('smoke failed')
        return { json: { ok: true } }
      },
    })
    assert.equal(result.code, 'AUT-3002')
  } finally {
    await rm(project, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('no checkpoint aborts with AUT-3003', async () => {
  const project = await mkdtemp(join(tmpdir(), 'svc-autopilot-proj-'))
  const ws = await workspaceDir()
  try {
    const result = await runTraining({
      plan,
      projectDir: project,
      upstreamDir: '/u',
      workspace: ws,
      config: baseConfig,
      runner: async () => ({ json: { ok: true } }),
    })
    assert.equal(result.code, 'AUT-3003')
  } finally {
    await rm(project, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})
