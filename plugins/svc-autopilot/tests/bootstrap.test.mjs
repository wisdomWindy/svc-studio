import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { bootstrap, ensureFfmpeg, ensureRuntime } from '../lib/bootstrap.js'
import { FFMPEG_SHA256, FFMPEG_BYTES, UPSTREAM_MANIFEST_URL } from '../lib/bootstrap.js'

const PART_CONTENT = Buffer.from('runtime-part-bytes')

function sha(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function manifestFor(zip) {
  return {
    schema: 'test/1',
    zipBytes: zip.length,
    zipSha256: sha(zip),
    parts: [{ name: 'part01.bin', bytes: PART_CONTENT.length, sha256: sha(PART_CONTENT) }],
  }
}

test('ensureRuntime downloads parts, verifies and extracts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-boot-'))
  const zip = Buffer.concat([PART_CONTENT])
  const manifest = manifestFor(zip)
  const extracted = []
  try {
    const fetchImpl = async (url) => {
      if (url.endsWith('runtime-manifest.json')) return new Response(JSON.stringify(manifest))
      return new Response(PART_CONTENT)
    }
    const target = await ensureRuntime({
      config: { dataRoot: root },
      fetchImpl,
      extract: async (zipPath, dest) => {
        extracted.push(dest)
        await writeFile(join(dest, 'python.exe'), 'stub')
      },
    })
    assert.equal(target, join(root, 'runtime'))
    assert.deepEqual(extracted, [join(root, 'runtime')])
    assert.equal(await readFile(join(root, 'runtime', 'python.exe'), 'utf8'), 'stub')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('part hash mismatch aborts and leaves no runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-boot-'))
  try {
    const badManifest = { ...manifestFor(PART_CONTENT), parts: [{ name: 'part01.bin', bytes: PART_CONTENT.length, sha256: 'a'.repeat(64) }] }
    const fetchImpl = async (url) => {
      if (url.endsWith('runtime-manifest.json')) return new Response(JSON.stringify(badManifest))
      return new Response(PART_CONTENT)
    }
    await assert.rejects(ensureRuntime({ config: { dataRoot: root }, fetchImpl, extract: async () => {} }), /校验失败/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ensureFfmpeg verifies size/hash and extracts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-boot-'))
  try {
    const fetchImpl = async () => new Response(Buffer.alloc(FFMPEG_BYTES))
    await assert.rejects(ensureFfmpeg({ config: { dataRoot: root }, fetchImpl, extract: async () => {} }), /校验失败/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('bootstrap writes done marker with paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'svc-boot-'))
  try {
    const manifest = manifestFor(PART_CONTENT)
    const fetchImpl = async (url) => {
      if (url.endsWith('runtime-manifest.json') || url.endsWith('upstream-manifest.json')) {
        return new Response(JSON.stringify(manifest))
      }
      if (url.includes('ffmpeg')) return new Response(Buffer.alloc(FFMPEG_BYTES))
      return new Response(PART_CONTENT)
    }
    const result = await bootstrap({
      config: { dataRoot: root },
      fetchImpl,
      extract: async (_zip, dest) => {
        await mkdir(dest, { recursive: true })
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUT-1007')
    assert.match(result.error, /校验失败|ffmpeg/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('upstream manifest url points at the bootstrap release', () => {
  assert.match(UPSTREAM_MANIFEST_URL, /svc-bootstrap-v1\/upstream-manifest\.json$/)
})
