/**
 * 交付包：mixed/vocals × flac24/wav16。
 * 转换器由调用方注入，避免插件硬编码 ffmpeg 路径。
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

/** 根据 delivery 配置决定需要哪些产物 */
export function deliveryPlan(config, { hasVocals }) {
  const format = config.delivery ?? 'both'
  const wantsMix = ['both', 'mix', 'flac', 'wav'].includes(format)
  const wantsVocals = hasVocals && ['both', 'vocals', 'flac', 'wav'].includes(format)
  const files = []
  if (wantsMix) {
    if (['both', 'flac', 'mix'].includes(format)) files.push({ name: 'mixed.flac', format: 'flac', bitDepth: 24, source: 'mixed' })
    if (['both', 'wav', 'mix'].includes(format)) files.push({ name: 'mixed.wav', format: 'wav', bitDepth: 16, source: 'mixed' })
  }
  if (wantsVocals) {
    if (['both', 'flac', 'vocals'].includes(format)) files.push({ name: 'vocals.flac', format: 'flac', bitDepth: 24, source: 'vocals' })
    if (['both', 'wav', 'vocals'].includes(format)) files.push({ name: 'vocals.wav', format: 'wav', bitDepth: 16, source: 'vocals' })
  }
  return {
    files,
    vocalsMissing: !hasVocals,
    vocalsMissingReason: hasVocals ? null : '目标为纯人声或未启用分离，无独立伴奏人声轨',
  }
}

/**
 * 执行交付。
 * @param {{
 *   workspace: string, config: any,
 *   mixedSource: string, vocalsSource?: string,
 *   convert: (input: string, output: string, format: string, bitDepth: number) => Promise<void>,
 * }} options
 */
export async function runDelivery(options) {
  const { workspace, config, mixedSource, vocalsSource, convert } = options
  const deliverDir = join(workspace, 'deliver')
  await mkdir(deliverDir, { recursive: true })
  const plan = deliveryPlan(config, { hasVocals: Boolean(vocalsSource) })
  const produced = []
  for (const file of plan.files) {
    const source = file.source === 'vocals' ? vocalsSource : mixedSource
    if (!source) continue
    const output = join(deliverDir, file.name)
    try {
      await convert(source, output, file.format, file.bitDepth)
      produced.push(file.name)
    } catch {
      return { ok: false, code: 'AUT-4002', produced, vocalsMissing: plan.vocalsMissing, deliverDir }
    }
  }
  return {
    ok: true,
    files: produced,
    vocalsMissing: plan.vocalsMissing,
    vocalsMissingReason: plan.vocalsMissingReason,
    deliverDir,
  }
}
