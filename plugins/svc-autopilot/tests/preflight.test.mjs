import assert from 'node:assert/strict'
import test from 'node:test'

import { discoverInstall, missingItems, preflight } from '../lib/preflight.js'

const config = {
  dataRoot: 'D:/data',
  runtimePython: 'D:/data/runtime/python.exe',
  workerModule: 'D:/data/worker',
  pretrainDir: 'D:/pretrain',
  workerEnv: {},
}

const passDoctor = {
  schema: 'svcstudio.doctor/1',
  items: [
    { id: 'python', state: 'pass', blocking: false, message: 'ok' },
    { id: 'gpu', state: 'pass', blocking: true, message: 'ok' },
    { id: 'ffmpeg', state: 'pass', blocking: false, message: 'ok' },
    { id: 'encoder', state: 'pass', blocking: false, message: 'ok' },
  ],
}

function doctorWith(items) {
  return { schema: 'svcstudio.doctor/1', items }
}

test('missingItems picks every non-pass item', () => {
  const missing = missingItems(doctorWith([
    { id: 'python', state: 'pass' },
    { id: 'encoder', state: 'fail', message: 'missing', fix: 'redownload' },
    { id: 'disk', state: 'warn', message: 'low', blocking: false },
  ]))
  assert.deepEqual(missing.map((item) => item.id), ['encoder', 'disk'])
  assert.equal(missing[0].fix, 'redownload')
})

test('healthy environment passes without repair', async () => {
  const calls = []
  const runner = async ({ args }) => {
    calls.push(args[0])
    return { json: passDoctor }
  }
  const result = await preflight({ config, runner })
  assert.equal(result.ok, true)
  assert.deepEqual(result.repaired, [])
  assert.equal(calls.filter((call) => call === 'dataset').length, 0)
})

test('missing models trigger ensure-models and recheck', async () => {
  let doctors = 0
  const calls = []
  const runner = async ({ args }) => {
    calls.push(args[0])
    if (args[0] === 'doctor') {
      doctors += 1
      return doctors === 1
        ? { json: doctorWith([{ id: 'encoder', state: 'fail', blocking: false, message: 'missing' }]) }
        : { json: passDoctor }
    }
    return { json: { ok: true } }
  }
  const result = await preflight({ config, runner })
  assert.equal(result.ok, true)
  assert.deepEqual(result.repaired, ['clean-models'])
  assert.ok(calls.includes('dataset'))
  assert.equal(doctors, 2)
})

test('still-missing items return AUT-1006 with fix hints', async () => {
  const runner = async ({ args }) => {
    if (args[0] === 'doctor') {
      return { json: doctorWith([{ id: 'gpu', state: 'fail', blocking: true, message: 'no gpu', fix: 'install driver' }]) }
    }
    return { json: { ok: true } }
  }
  const result = await preflight({ config, runner })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUT-1006')
  assert.equal(result.missing[0].fix, 'install driver')
})

test('doctor failure returns AUT-1006 instead of throwing', async () => {
  const runner = async () => {
    throw new Error('spawn failed')
  }
  const result = await preflight({ config, runner })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUT-1006')
  assert.equal(result.missing[0].id, 'runtime')
})

test('discoverInstall finds a real layout', async () => {
  const found = discoverInstall(['D:/no-such-dir'])
  assert.ok(found === null)
})
