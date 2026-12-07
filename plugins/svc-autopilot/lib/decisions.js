/**
 * 三个阶段（数据集 / 预处理 / 推理）的参数决策。
 * 全部为纯函数：输入 analysis + scenario + policy，输出 stages 片段与决策依据。
 */

import {
  ENGINE_ORDER,
  SLICE,
  baseVariant,
  candidateMatrix,
  round3,
} from './policy.js'

/**
 * @param {import('./analysis.js').Analysis} analysis
 * @param {{name:string}} scenario
 * @param {{maxCandidates:number}} config
 */
export function decideDataset(analysis, scenario, config) {
  const agg = analysis.aggregate
  const separate = Boolean(agg.hasAccompaniment)
  const cleanSteps = decideCleanSteps(agg)
  const [min, max] = scenario.name === 'cover' ? SLICE.cover : SLICE.other
  return {
    stage: {
      separate,
      engineOrder: separate ? [...ENGINE_ORDER] : [],
      cleanSteps,
      sliceSeconds: [min, max],
    },
    decisions: [
      decision('dataset', 'separate', separate, `hasAccompaniment=${agg.hasAccompaniment}`, null),
      decision('dataset', 'cleanSteps', cleanSteps.join(',') || 'none', cleanBasis(agg), null),
      decision('dataset', 'sliceSeconds', `${min}-${max}s`, `scenario=${scenario.name}`, null),
      decision('dataset', 'maxCandidates', config.maxCandidates, 'config.maxCandidates', null),
    ],
  }
}

/** 清洗档位：高频缺失先去混响/和声；噪声高才考虑降噪（需前后对比，M2 执行时校验） */
export function decideCleanSteps(agg) {
  /** @type {string[]} */
  const steps = []
  if (agg.bandwidthLevel === 'dull' || agg.bandwidthLevel === 'bad') {
    steps.push('dereverb', 'deharmony')
  }
  if (agg.dnsmos.bak !== null && agg.dnsmos.bak < 2.5) {
    steps.push('denoise')
  }
  return steps
}

function cleanBasis(agg) {
  return `bandwidthLevel=${agg.bandwidthLevel ?? 'unknown'}, bak=${agg.dnsmos.bak ?? 'unknown'}`
}

/**
 * @param {import('./analysis.js').Analysis} analysis
 * @param {{name:string}} scenario
 * @param {{gpuVramGb:number}} config
 */
export function decidePreprocess(analysis, scenario, config) {
  const agg = analysis.aggregate
  const effectiveMinutes = agg.effectiveMinutes
  const dynamicRangeDb = agg.dynamicRangeDb ?? 0
  const f0 = scenario.name === 'trial' || effectiveMinutes < 10 ? 'fcpe' : 'rmvpe'
  const volEmb = scenario.name === 'cover' || dynamicRangeDb > 12
  const tiny = effectiveMinutes < 30 || config.gpuVramGb < 8 || scenario.name === 'trial'
  const loudnessMatch = dynamicRangeDb > 12
  const variant = baseVariant({ tiny, volEmb })
  return {
    stage: { encoder: 'vec768l12', f0, volEmb, tiny, loudnessMatch, baseVariant: variant },
    decisions: [
      decision('preprocess', 'f0', f0, `scenario=${scenario.name}, effectiveMinutes=${effectiveMinutes}`, 10),
      decision('preprocess', 'volEmb', volEmb, `scenario=${scenario.name}, dynamicRangeDb=${dynamicRangeDb}`, 12),
      decision('preprocess', 'tiny', tiny, `effectiveMinutes=${effectiveMinutes}, vram=${config.gpuVramGb}GB`, null),
      decision('preprocess', 'loudnessMatch', loudnessMatch, `dynamicRangeDb=${dynamicRangeDb}`, 12),
      decision('preprocess', 'baseVariant', variant, 'tiny+volEmb 映射', null),
    ],
  }
}

/**
 * @param {import('./analysis.js').Analysis} analysis
 * @param {{name:string}} scenario
 * @param {{maxCandidates:number}} config
 */
export function decideInference(analysis, scenario, config) {
  const agg = analysis.aggregate
  const targetF0 = round3(agg.f0MedianHz ?? 300)
  const separate = Boolean(agg.hasAccompaniment)
  const matrix = candidateMatrix(config.maxCandidates)
  return {
    stage: {
      separate,
      targetF0,
      candidateMatrix: matrix,
      maxCandidates: config.maxCandidates,
      whisper: config.whisper ?? 'auto',
      delivery: config.delivery ?? 'both',
    },
    decisions: [
      decision('inference', 'separate', separate, `hasAccompaniment=${agg.hasAccompaniment}`, null),
      decision('inference', 'targetF0', targetF0, '源素材 F0 中位数', null),
      decision('inference', 'candidates', matrix.length, `maxCandidates=${config.maxCandidates}`, null),
      decision('inference', 'scenario', scenario.name, '场景判定结果', null),
    ],
  }
}

/** AC-1..N 的统一决策记录结构 */
export function decision(stage, item, value, basis, threshold) {
  return { stage, item, value, basis, threshold }
}
