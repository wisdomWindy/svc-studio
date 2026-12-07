/**
 * 底模自动下载：so-vits-svc 4.8.1 / sovits44k 三个变体。
 * 权重托管在本仓库的 `pretrain-sovits44k-v1` release，逐文件 sha256 校验。
 */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const PRETRAIN_RELEASE = 'pretrain-sovits44k-v1'
const RELEASE_BASE = `https://github.com/wisdomWindy/svc-studio/releases/download/${PRETRAIN_RELEASE}`

/** 变体 → 目录 + 文件（大小/哈希来自 2026-12-07 本地实测） */
export const VARIANTS = {
  vec768l12: {
    dir: 'vec768l12',
    files: [
      {
        asset: 'vec768l12__G_0.pth',
        name: 'G_0.pth',
        size: 209268661,
        sha256: '9d3e408786013590bb3574ade2831ab62c989d303834742fe73ca8d5552d2f03',
      },
      {
        asset: 'vec768l12__D_0.pth',
        name: 'D_0.pth',
        size: 187027770,
        sha256: '60b6936d55d2cfaa717033eafe9d98dbe44d322e6adaf7be7c1c5a835ebb7177',
      },
    ],
  },
  vol_emb: {
    dir: 'vec768l12/vol_emb',
    files: [
      {
        asset: 'vec768l12__vol_emb__G_0.pth',
        name: 'G_0.pth',
        size: 209270847,
        sha256: '176d6e0dde4ba7de5ebfe1d01a1afebb161ec9945ea5cbee3131f187f53b39be',
      },
      {
        asset: 'vec768l12__vol_emb__D_0.pth',
        name: 'D_0.pth',
        size: 187027770,
        sha256: '2506a5457b2f6133563418ab0429463d3ca9788cc2575979d3839a8699b3c158',
      },
    ],
  },
  tiny: {
    dir: 'tiny/vec768l12_vol_emb',
    files: [
      {
        asset: 'tiny__vec768l12_vol_emb__G_0.pth',
        name: 'G_0.pth',
        size: 128459314,
        sha256: 'b4a3df21655aca0b73497e5ea74c4c347c66085def05263136741aae4c476fdd',
      },
      {
        asset: 'tiny__vec768l12_vol_emb__D_0.pth',
        name: 'D_0.pth',
        size: 187029190,
        sha256: '3f653339e71ddc481375b5c6118d04ace2b2878490e6b0729cccb91beb0d2ffc',
      },
    ],
  },
}

/** plan 决定需要哪个变体 */
export function variantForPlan(plan) {
  const pre = plan?.stages?.preprocess
  if (!pre) return ['vec768l12']
  if (pre.tiny) return ['tiny']
  if (pre.volEmb) return ['vol_emb']
  return ['vec768l12']
}

/** 底模根目录 */
export function pretrainRoot(config) {
  const base = config.pretrainDir || join(config.dataRoot, 'pretrain')
  return join(base, 'sovits44k')
}

/** 单个文件目标路径 */
export function variantDir(config, variant) {
  return join(pretrainRoot(config), VARIANTS[variant].dir)
}

async function sha256File(path) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/** 校验：大小 + sha256 */
export async function verifyFile(path, expected) {
  try {
    const info = await stat(path)
    if (info.size !== expected.size) return false
    return (await sha256File(path)) === expected.sha256
  } catch {
    return false
  }
}

/** 下载一个文件（支持断点续传），校验后原子落盘 */
export async function downloadFile({ url, dest, expected, fetchImpl = fetch, onProgress }) {
  await mkdir(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  let offset = 0
  if (existsSync(tmp)) {
    offset = (await stat(tmp)).size
    if (offset >= expected.size) {
      await rm(tmp, { force: true })
      offset = 0
    }
  }
  const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {}
  const response = await fetchImpl(url, { headers })
  if (!response.ok && response.status !== 206) {
    throw new Error(`下载失败 ${response.status}: ${url}`)
  }
  if (!response.body) throw new Error('响应没有 body')

  const stream = Readable.fromWeb(response.body)
  await pipeline(stream, createWriteStream(tmp, { flags: offset > 0 && response.status === 206 ? 'a' : 'w' }))
  await new Promise((resolve) => (onProgress ? onProgress(expected.size) : resolve()))

  if (!(await verifyFile(tmp, expected))) {
    await rm(tmp, { force: true })
    throw new Error(`校验失败（sha256/size 不符）：${expected.name}`)
  }
  await rename(tmp, dest)
  return dest
}

/**
 * 确保指定变体的底模就绪。
 * @returns {Promise<{ok:boolean, downloaded:string[], verified:string[], failed:Array<{asset:string,error:string}>, dirs:string[]}>}
 */
export async function ensurePretrain({ config, variants = ['vec768l12'], fetchImpl = fetch, onProgress, manifest = VARIANTS }) {
  const downloaded = []
  const verified = []
  const failed = []
  const dirs = []

  for (const variant of variants) {
    const spec = manifest[variant]
    if (!spec) {
      failed.push({ asset: variant, error: '未知变体' })
      continue
    }
    const dir = join(pretrainRoot(config), spec.dir)
    dirs.push(dir)
    for (const file of spec.files) {
      const dest = join(dir, file.name)
      if (await verifyFile(dest, file)) {
        verified.push(file.name)
        continue
      }
      try {
        await downloadFile({
          url: `${RELEASE_BASE}/${encodeURIComponent(file.asset)}`,
          dest,
          expected: file,
          fetchImpl,
          onProgress,
        })
        downloaded.push(`${variant}/${file.name}`)
      } catch (error) {
        failed.push({ asset: file.asset, error: error?.message ?? String(error) })
      }
    }
  }
  return { ok: failed.length === 0, downloaded, verified, failed, dirs }
}
