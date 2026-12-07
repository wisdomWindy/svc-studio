/**
 * 真实 worker 冒烟：用真实运行时对指定目录跑 qc/mos/bandwidth/singing，
 * 走 normalizeAnalysis，打印 analysis 摘要。
 *
 * 用法：
 *   node scripts/smoke-analysis.mjs <runtimePython> <workerDir> <sampleDir> [ffmpegPath]
 */

import { normalizeAnalysis } from '../lib/analysis.js'
import { runWorker } from '../lib/worker.js'

const [python, workerDir, sampleDir, ffmpeg] = process.argv.slice(2)
if (!python || !workerDir || !sampleDir) {
  console.error('usage: node scripts/smoke-analysis.mjs <python> <workerDir> <sampleDir> [ffmpeg]')
  process.exit(2)
}

const env = {
  SVCSTUDIO_FFMPEG: ffmpeg ?? '',
  SVCSTUDIO_DNSMOS_DIR: process.env.SVCSTUDIO_DNSMOS_DIR ?? '',
  PYTHONIOENCODING: 'utf-8',
}

const call = (sub) =>
  runWorker({
    python,
    workerModule: workerDir,
    args: ['dataset', sub, '--root', sampleDir],
    timeoutMs: 300_000,
    env,
  }).then((result) => result.json)

const [qc, mos, bandwidth, singing] = await Promise.all([
  call('qc'),
  call('mos').catch(() => null),
  call('bandwidth').catch(() => null),
  call('singing').catch(() => null),
])

const analysis = normalizeAnalysis({ qc, mos, bandwidth, singing, hasAccompaniment: false })
console.log(JSON.stringify({ ok: true, analysis }, null, 2))
