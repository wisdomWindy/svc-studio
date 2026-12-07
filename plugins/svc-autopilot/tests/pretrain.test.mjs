import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ensurePretrain, variantForPlan, VARIANTS, verifyFile } from '../lib/pretrain.js'

const CONTENT = Buffer.from('pretrained-weights-bytes')
const sha = 'PLACEHOLDER'

function fakeManifest(size, sha256) {
  return {
    test: {
      dir: 'vec768l12',
      files: [{ asset: 'test__G_0.pth', name: 'G_0.pth', size, sha256 }],
    },
  }
}

async function sha256(buffer) {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(buffer).digest('hex')
}

test('variantForPlan maps preprocess flags to variants', () => {
  assert.deepEqual(variantForPlan({ stages: { preprocess: { tiny: false, volEmb: false } } }), ['vec768l12'])
  assert.deepEqual(variantForPlan({ stages: { preprocess: { tiny: false, volEmb: true } } }), ['vol_emb'])
  assert.deepEqual(variantForPlan({ stages: { preprocess: { tiny: true, volEmb: true } } }), ['tiny'])
  assert.deepEqual(variantForPlan(null), ['vec768l12'])
})

test('verifyFile accepts matching size and hash, rejects mismatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svc-pretrain-'))
  try {
    const path = join(dir, 'G_0.pth')
    await writeFile(path, CONTENT)
    const expected = { name: 'G_0.pth', size: CONTENT.length, sha256: await sha256(CONTENT) }
    assert.equal(await verifyFile(path, expected), true)
    assert.equal(await verifyFile(path, { ...expected, sha256: '0'.repeat(64) }), false)
    assert.equal(await verifyFile(path, { ...expected, size: 1 }), false)
    assert.equal(await verifyFile(join(dir, 'missing.pth'), expected), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ensurePretrain downloads, verifies and writes the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svc-pretrain-'))
  try {
    const expectedSha = await sha256(CONTENT)
    const manifest = fakeManifest(CONTENT.length, expectedSha)
    const fetchImpl = async () => new Response(CONTENT, { status: 200 })
    const result = await ensurePretrain({
      config: { dataRoot: dir, pretrainDir: dir },
      variants: ['test'],
      manifest,
      fetchImpl,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.downloaded, ['test/G_0.pth'])
    const stored = await readFile(join(dir, 'sovits44k', 'vec768l12', 'G_0.pth'))
    assert.deepEqual(stored, CONTENT)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ensurePretrain skips files that already verify', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svc-pretrain-'))
  try {
    const expectedSha = await sha256(CONTENT)
    const manifest = fakeManifest(CONTENT.length, expectedSha)
    const dest = join(dir, 'sovits44k', 'vec768l12', 'G_0.pth')
    await (await import('node:fs/promises')).mkdir(join(dir, 'sovits44k', 'vec768l12'), { recursive: true })
    await writeFile(dest, CONTENT)
    let called = 0
    const result = await ensurePretrain({
      config: { dataRoot: dir, pretrainDir: dir },
      variants: ['test'],
      manifest,
      fetchImpl: async () => {
        called += 1
        return new Response(CONTENT)
      },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.verified, ['G_0.pth'])
    assert.equal(called, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hash mismatch is reported, partial file removed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'svc-pretrain-'))
  try {
    const manifest = fakeManifest(CONTENT.length, 'f'.repeat(64))
    const result = await ensurePretrain({
      config: { dataRoot: dir, pretrainDir: dir },
      variants: ['test'],
      manifest,
      fetchImpl: async () => new Response(CONTENT),
    })
    assert.equal(result.ok, false)
    assert.equal(result.failed.length, 1)
    assert.match(result.failed[0].error, /校验失败/)
    await assert.rejects(readFile(join(dir, 'sovits44k', 'vec768l12', 'G_0.pth.part')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('manifest exposes all three real variants', () => {
  assert.deepEqual(Object.keys(VARIANTS).sort(), ['tiny', 'vec768l12', 'vol_emb'])
  for (const spec of Object.values(VARIANTS)) {
    assert.equal(spec.files.length, 2)
    for (const file of spec.files) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/)
      assert.ok(file.size > 100_000_000)
    }
  }
})
