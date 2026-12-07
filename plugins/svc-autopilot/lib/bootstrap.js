/**
 * 自举：没有安装 SVC Studio 时，下载 runtime / upstream / ffmpeg 到 dataRoot。
 * 全部按 sha256 校验；任何一步失败即中止，不进入训练。
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

import { downloadFile } from './pretrain.js'

const RELEASE = 'https://github.com/wisdomWindy/svc-studio/releases/download'
export const RUNTIME_MANIFEST_URL = `${RELEASE}/v0.5.5/runtime-manifest.json`
export const UPSTREAM_MANIFEST_URL = `${RELEASE}/svc-bootstrap-v1/upstream-manifest.json`
export const FFMPEG_URL = `${RELEASE}/svc-bootstrap-v1/ffmpeg-9.1-essentials.zip`
export const FFMPEG_SHA256 = '017714c26ceac02d1361cab5a4755ad866096a7f7d7950c7f2f75c2d82338fcb'
export const FFMPEG_BYTES = 40470547

/** tar 解压（Windows 10+ 的 bsdtar 支持 zip） */
export function extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xf', zipPath, '-C', destDir], { windowsHide: true })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`解压失败 ${code}: ${stderr.slice(-300)}`))))
  })
}

async function fetchJson(url, fetchImpl = fetch) {
  const res = await fetchImpl(url)
  if (!res.ok) throw new Error(`清单下载失败 ${res.status}: ${url}`)
  return res.json()
}

/** 拼接分片为一个文件 */
async function concatParts(paths, outPath) {
  const out = createWriteStream(outPath)
  try {
    for (const path of paths) {
      await new Promise((resolve, reject) => {
        const input = createReadStream(path)
        input.on('error', reject)
        input.on('end', resolve)
        input.pipe(out, { end: false })
      })
    }
  } finally {
    out.end()
    await new Promise((resolve) => out.on('close', resolve))
  }
}

/**
 * 分片下载 → 逐片校验 → 拼接 → 整包校验。
 * @returns {Promise<string>} zip 路径
 */
async function fetchParts({ manifest, baseUrl, workDir, fetchImpl, onProgress, label }) {
  await mkdir(workDir, { recursive: true })
  const paths = []
  for (const [index, part] of manifest.parts.entries()) {
    const dest = join(workDir, part.name)
    await downloadFile({
      url: `${baseUrl}/${encodeURIComponent(part.name)}`,
      dest,
      expected: { name: part.name, size: part.bytes, sha256: part.sha256 },
      fetchImpl,
      onProgress: onProgress ? (bytes) => onProgress({ label, part: index + 1, total: manifest.parts.length, bytes }) : undefined,
    })
    paths.push(dest)
  }
  const zipPath = join(workDir, `${label}.zip`)
  await concatParts(paths, zipPath)
  const info = await stat(zipPath)
  if (info.size !== manifest.zipBytes) throw new Error(`${label} 整包大小不符：${info.size} != ${manifest.zipBytes}`)
  const digest = await sha256File(zipPath)
  if (digest !== manifest.zipSha256) throw new Error(`${label} 整包 sha256 不符`)
  return zipPath
}

async function sha256File(path) {
  const { createHash } = await import('node:crypto')
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest('hex')
}

/** 自举运行时 */
export async function ensureRuntime({ config, fetchImpl = fetch, extract = extractZip, onProgress }) {
  const manifest = await fetchJson(RUNTIME_MANIFEST_URL, fetchImpl)
  const workDir = join(config.dataRoot, '.bootstrap', 'runtime')
  const zipPath = await fetchParts({
    manifest,
    baseUrl: `${RELEASE}/v0.5.5`,
    workDir,
    fetchImpl,
    onProgress,
    label: 'runtime',
  })
  const target = join(config.dataRoot, 'runtime')
  await mkdir(target, { recursive: true })
  await extract(zipPath, target)
  await rm(workDir, { recursive: true, force: true })
  return target
}

/** 自举 upstream（含 pretrain 与 uvr5 模型） */
export async function ensureUpstream({ config, fetchImpl = fetch, extract = extractZip, onProgress }) {
  const manifest = await fetchJson(UPSTREAM_MANIFEST_URL, fetchImpl)
  const workDir = join(config.dataRoot, '.bootstrap', 'upstream')
  const zipPath = await fetchParts({
    manifest,
    baseUrl: `${RELEASE}/svc-bootstrap-v1`,
    workDir,
    fetchImpl,
    onProgress,
    label: 'upstream',
  })
  const target = join(config.dataRoot, 'upstream')
  await mkdir(target, { recursive: true })
  await extract(zipPath, target)
  await rm(workDir, { recursive: true, force: true })
  return target
}

/** 自举 ffmpeg */
export async function ensureFfmpeg({ config, fetchImpl = fetch, extract = extractZip }) {
  const workDir = join(config.dataRoot, '.bootstrap', 'ffmpeg')
  const zipPath = join(workDir, 'ffmpeg.zip')
  await mkdir(workDir, { recursive: true })
  await downloadFile({
    url: FFMPEG_URL,
    dest: zipPath,
    expected: { name: 'ffmpeg.zip', size: FFMPEG_BYTES, sha256: FFMPEG_SHA256 },
    fetchImpl,
  })
  const target = join(config.dataRoot, 'bin')
  await mkdir(target, { recursive: true })
  await extract(zipPath, target)
  await rm(workDir, { recursive: true, force: true })
  return target
}

/**
 * 完整自举。
 * @returns {Promise<{ok:boolean, code?:string, paths:object, error?:string}>}
 */
export async function bootstrap({ config, fetchImpl = fetch, extract = extractZip, onProgress }) {
  const paths = {
    dataRoot: config.dataRoot,
    runtimePython: join(config.dataRoot, 'runtime', 'python.exe'),
    workerModule: join(config.dataRoot, 'runtime', 'worker'),
    upstreamDir: join(config.dataRoot, 'upstream'),
    pretrainDir: join(config.dataRoot, 'upstream', 'pretrain'),
    ffmpegPath: join(config.dataRoot, 'bin', 'ffmpeg.exe'),
  }
  try {
    await ensureRuntime({ config, fetchImpl, extract, onProgress })
    await ensureUpstream({ config, fetchImpl, extract, onProgress })
    await ensureFfmpeg({ config, fetchImpl, extract })
    await writeFile(join(config.dataRoot, '.bootstrap', 'done.json'), JSON.stringify({ paths, at: new Date().toISOString() }, null, 2))
    return { ok: true, paths }
  } catch (error) {
    return { ok: false, code: 'AUT-1007', error: error?.message ?? String(error), paths }
  }
}

/** 已自举完成则返回路径 */
export async function readBootstrapMarker(dataRoot) {
  try {
    return JSON.parse(await (await import('node:fs/promises')).readFile(join(dataRoot, '.bootstrap', 'done.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 自举目录是否非空（粗略判断） */
export async function hasRuntime(dataRoot) {
  try {
    return (await stat(join(dataRoot, 'runtime', 'python.exe'))).isFile()
  } catch {
    return false
  }
}
