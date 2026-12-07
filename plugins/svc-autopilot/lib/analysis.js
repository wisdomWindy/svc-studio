/**
 * 指标归一化：把 worker 的 qc / mos / bandwidth / singing JSON 转成 analysis 契约。
 *
 * 字段名以真实 worker 输出为准（2026-12-07 校准）：
 * - qc:        summary.totalSeconds / metrics.silenceRatio / metrics.clippingRatio / metrics.loudness
 * - mos:       summary.medianOvrl / medianSig / medianBak
 * - bandwidth: medianRolloffHz / verdict.level
 * - singing:   entries[].voicedRatio / f0MedianHz / sustainedRatio
 */

import { GATE } from './policy.js'

/**
 * @typedef {{
 *   schema:string,
 *   sources:Array<Record<string, unknown>>,
 *   aggregate:{
 *     totalSeconds:number, effectiveMinutes:number,
 *     silenceRatio:number, clipRatio:number, dynamicRangeDb:number|null,
 *     dnsmos:{ovrl:number|null,sig:number|null,bak:number|null},
 *     bandwidthHz:number|null, bandwidthLevel:string|null,
 *     sustainedRatio:number|null, f0MedianHz:number|null, voicedRatio:number|null,
 *     hasAccompaniment:boolean, cleaned:boolean,
 *   },
 *   degraded:boolean,
 *   skippedRules:string[],
 *   collectedAt:string,
 * }} Analysis
 */

/**
 * @param {{
 *   qc: any, mos?: any, bandwidth?: any, singing?: any,
 *   hasAccompaniment?: boolean, cleaned?: boolean,
 * }} raw
 * @returns {Analysis}
 */
export function normalizeAnalysis(raw) {
  const skippedRules = []
  const qc = raw.qc ?? {}
  const files = Array.isArray(qc.files) ? qc.files : []

  const totalSeconds = numberOr(qc.summary?.totalSeconds, sumBy(files, 'seconds'))
  const silenceRatio = numberOr(qc.metrics?.silenceRatio, weightedRatio(files, 'silenceRatio', 'seconds'))
  const clipRatio = numberOr(qc.metrics?.clippingRatio, weightedRatio(files, 'clippingRatio', 'seconds'))
  const loudness = qc.metrics?.loudness ?? {}
  const dynamicRangeDb =
    loudness.p90 !== undefined && loudness.p10 !== undefined
      ? round2(Number(loudness.p90) - Number(loudness.p10))
      : null

  const dnsmos = {
    ovrl: numberOr(raw.mos?.summary?.medianOvrl, null),
    sig: numberOr(raw.mos?.summary?.medianSig, null),
    bak: numberOr(raw.mos?.summary?.medianBak, null),
  }
  if (dnsmos.ovrl === null) skippedRules.push('LOW_QUALITY')

  const bandwidthHz = numberOr(raw.bandwidth?.medianRolloffHz, null)
  const bandwidthLevel = raw.bandwidth?.verdict?.level ?? null
  if (bandwidthHz === null) skippedRules.push('TOO_DULL')

  const entries = Array.isArray(raw.singing?.entries) ? raw.singing.entries : []
  const voicedRatio = meanBy(entries, 'voicedRatio')
  const sustainedRatio = meanBy(entries, 'sustainedRatio')
  const f0MedianHz = medianBy(entries, 'f0MedianHz')
  if (voicedRatio === null) skippedRules.push('NO_VOICE_DETECTED')

  return {
    schema: 'svc-autopilot/analysis@1',
    sources: files.map((file) => ({
      path: file.relPath ?? file.path ?? '',
      seconds: numberOr(file.seconds, 0),
      sampleRate: numberOr(file.sampleRate, null),
      channels: numberOr(file.channels, null),
      silenceRatio: numberOr(file.silenceRatio, null),
      clipRatio: numberOr(file.clippingRatio, null),
      dnsmos: {
        ovrl: numberOr(file.ovrl, null),
        sig: numberOr(file.sig, null),
        bak: numberOr(file.bak, null),
      },
    })),
    aggregate: {
      totalSeconds: round2(totalSeconds),
      effectiveMinutes: round2(computeEffectiveMinutes(totalSeconds, silenceRatio)),
      silenceRatio: round3(silenceRatio),
      clipRatio: round3(clipRatio),
      dynamicRangeDb,
      dnsmos: {
        ovrl: dnsmos.ovrl === null ? null : round3(dnsmos.ovrl),
        sig: dnsmos.sig === null ? null : round3(dnsmos.sig),
        bak: dnsmos.bak === null ? null : round3(dnsmos.bak),
      },
      bandwidthHz,
      bandwidthLevel,
      sustainedRatio: sustainedRatio === null ? null : round3(sustainedRatio),
      f0MedianHz: f0MedianHz === null ? null : round3(f0MedianHz),
      voicedRatio,
      hasAccompaniment: Boolean(raw.hasAccompaniment),
      cleaned: Boolean(raw.cleaned),
    },
    degraded: skippedRules.length > 0,
    skippedRules,
    collectedAt: new Date().toISOString(),
  }
}

/** 有效分钟 = 总分钟 × (1 − 静音比) × 去重折扣 */
export function computeEffectiveMinutes(totalSeconds, silenceRatio) {
  return (totalSeconds / 60) * (1 - silenceRatio) * GATE.dedupFactor
}

function weightedRatio(files, ratioKey, weightKey) {
  let weighted = 0
  let weightSum = 0
  for (const file of files) {
    const ratio = numberOr(file[ratioKey], null)
    const weight = numberOr(file[weightKey], 0)
    if (ratio === null || weight <= 0) continue
    weighted += ratio * weight
    weightSum += weight
  }
  return weightSum > 0 ? weighted / weightSum : 0
}

function sumBy(items, key) {
  return items.reduce((sum, item) => sum + (numberOr(item[key], 0) ?? 0), 0)
}

function meanBy(items, key) {
  const values = items.map((item) => numberOr(item[key], null)).filter((value) => value !== null)
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function medianBy(items, key) {
  const values = items
    .map((item) => numberOr(item[key], null))
    .filter((value) => value !== null)
    .sort((a, b) => a - b)
  if (values.length === 0) return null
  const mid = Math.floor(values.length / 2)
  return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid]
}

export function numberOr(value, fallback) {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}
