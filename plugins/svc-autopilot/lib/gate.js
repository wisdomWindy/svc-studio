/**
 * 可用性门禁：按固定顺序判定，首个命中即拒绝。
 * 拒绝不是失败（PRD §9.2.1）：不产生训练产物，只给原因与建议。
 */

import { GATE } from './policy.js'

/** @typedef {{status:'pass'}|{status:'rejected',code:string,metric:number|null,threshold:number|null,advice:string}} GateResult */

/**
 * @param {import('./analysis.js').Analysis} analysis
 * @param {typeof GATE} gate
 * @returns {GateResult}
 */
export function evaluateGate(analysis, gate = GATE) {
  const agg = analysis.aggregate

  if (!agg.totalSeconds || agg.totalSeconds <= 0) {
    return reject('INSUFFICIENT_MATERIAL', null, null, '没有可解码的音频，请重新导出后上传')
  }

  if (agg.effectiveMinutes < gate.minEffectiveMinutes) {
    return reject(
      'INSUFFICIENT_MATERIAL',
      agg.effectiveMinutes,
      gate.minEffectiveMinutes,
      `有效素材仅 ${agg.effectiveMinutes.toFixed(1)} 分钟（去静音后），建议重新上传至少 ${gate.minEffectiveMinutes} 分钟的同一人声`,
    )
  }

  if (agg.silenceRatio > gate.maxSilenceRatio) {
    return reject(
      'TOO_MUCH_SILENCE',
      agg.silenceRatio,
      gate.maxSilenceRatio,
      `静音占比 ${(agg.silenceRatio * 100).toFixed(0)}%，请剪掉空白段或重新录制`,
    )
  }

  if (agg.clipRatio > gate.maxClipRatio) {
    return reject(
      'SEVERE_CLIPPING',
      agg.clipRatio,
      gate.maxClipRatio,
      `削波占比 ${(agg.clipRatio * 100).toFixed(1)}%，录音已失真且不可修复，请降低输入增益重新录制`,
    )
  }

  if (agg.voicedRatio !== null && agg.voicedRatio < gate.minVoicedRatio) {
    return reject(
      'NO_VOICE_DETECTED',
      agg.voicedRatio,
      gate.minVoicedRatio,
      '检测不到稳定人声（可能是纯音乐或噪声），请上传包含人声的素材',
    )
  }

  if (agg.bandwidthHz !== null && agg.bandwidthHz < gate.minBandwidthHz) {
    if (!gate.cleanCanImproveBandwidth) {
      return reject(
        'TOO_DULL',
        agg.bandwidthHz,
        gate.minBandwidthHz,
        `素材高频仅到 ${Math.round(agg.bandwidthHz)}Hz，训练只会得到闷音色；请更换无损/高码率素材`,
      )
    }
  }

  if (agg.dnsmos.ovrl !== null) {
    if (agg.dnsmos.ovrl < gate.minOvrl) {
      return reject(
        'LOW_QUALITY',
        agg.dnsmos.ovrl,
        gate.minOvrl,
        `DNSMOS ${agg.dnsmos.ovrl.toFixed(2)} 低于可用下限，建议在安静环境重新录制`,
      )
    }
    if (agg.dnsmos.ovrl < gate.warnOvrl && !agg.cleaned) {
      return reject(
        'LOW_QUALITY',
        agg.dnsmos.ovrl,
        gate.warnOvrl,
        `DNSMOS ${agg.dnsmos.ovrl.toFixed(2)} 偏低且未启用清洗，请提供更干净的素材或允许清洗后重试`,
      )
    }
  }

  return { status: 'pass' }
}

/**
 * @param {string} code
 * @param {number|null} metric
 * @param {number|null} threshold
 * @param {string} advice
 * @returns {GateResult}
 */
function reject(code, metric, threshold, advice) {
  return { status: 'rejected', code, metric, threshold, advice }
}
