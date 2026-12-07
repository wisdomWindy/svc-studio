/**
 * 候选评分：min-max 归一化 + 场景权重 + 平局规则。
 * 纯函数，不读写文件。
 */

/** 维度键与"越大越好"标记 */
const DIMENSIONS = {
  ovrl: true,
  bak: true,
  bandwidthMatch: true,
  f0: true,
  loudness: true,
  artifact: true,
  cer: true,
}

/**
 * 候选集内 min-max 归一化；缺失（null/NaN）返回 null。
 * @param {Array<Record<string, number|null>>} candidates
 * @returns {Array<Record<string, number|null>>}
 */
export function normalizeDimensions(candidates) {
  const keys = Object.keys(DIMENSIONS)
  const ranges = {}
  for (const key of keys) {
    const values = candidates.map((item) => item[key]).filter((value) => Number.isFinite(value))
    ranges[key] = values.length ? { min: Math.min(...values), max: Math.max(...values) } : null
  }
  return candidates.map((candidate) => {
    /** @type {Record<string, number|null>} */
    const out = {}
    for (const key of keys) {
      const value = candidate[key]
      const range = ranges[key]
      if (!Number.isFinite(value) || !range) {
        out[key] = null
        continue
      }
      out[key] = range.max === range.min ? 1 : (value - range.min) / (range.max - range.min)
    }
    return out
  })
}

/**
 * 加权综合分：缺失维度按剩余权重重新归一化。
 * @param {Record<string, number>} weights
 * @param {Record<string, number|null>} normalized
 */
export function compositeScore(weights, normalized) {
  let weightSum = 0
  let total = 0
  for (const [key, weight] of Object.entries(weights)) {
    if (!weight) continue
    const value = normalized[key]
    if (!Number.isFinite(value)) continue
    weightSum += weight
    total += weight * value
  }
  return weightSum > 0 ? total / weightSum : null
}

/**
 * @param {Array<{id:string, metrics:Record<string,number|null>, durationSeconds?:number, clipRatio?:number}>} candidates
 * @param {Record<string, number>} weights
 */
export function rankCandidates(candidates, weights) {
  const normalized = normalizeDimensions(candidates.map((candidate) => candidate.metrics))
  const scored = candidates.map((candidate, index) => ({
    ...candidate,
    normalized: normalized[index],
    score: compositeScore(weights, normalized[index]),
  }))
  scored.sort(compareCandidates)
  return scored
}

/** 分数高 → OVRL 高 → 削波低 → 时长与源一致 */
export function compareCandidates(a, b) {
  if ((b.score ?? -1) !== (a.score ?? -1)) return (b.score ?? -1) - (a.score ?? -1)
  const ovrl = (b.metrics.ovrl ?? -1) - (a.metrics.ovrl ?? -1)
  if (ovrl !== 0) return ovrl
  const clip = (a.clipRatio ?? 0) - (b.clipRatio ?? 0)
  if (clip !== 0) return clip
  return (a.durationSeconds ?? 0) - (b.durationSeconds ?? 0)
}

/** 最优候选；全部分数缺失时返回第一个并标记 degraded */
export function pickBest(candidates, weights) {
  if (candidates.length === 0) return null
  const ranked = rankCandidates(candidates, weights)
  const best = ranked[0]
  const degraded = !Number.isFinite(best.score)
  return { best, ranked, degraded }
}

/** 带宽匹配：与源差 ≤1kHz 记 1，线性衰减到 4kHz 记 0 */
export function bandwidthMatch(candidateHz, sourceHz) {
  if (!Number.isFinite(candidateHz) || !Number.isFinite(sourceHz)) return null
  const diff = Math.abs(candidateHz - sourceHz)
  if (diff <= 1000) return 1
  return Math.max(0, 1 - (diff - 1000) / 3000)
}

/** F0 精度：半音误差 ≤0.5 满分，≥3 记 0 */
export function f0Accuracy(actualHz, expectedHz) {
  if (!Number.isFinite(actualHz) || !Number.isFinite(expectedHz) || actualHz <= 0 || expectedHz <= 0) return null
  const semitones = Math.abs(12 * Math.log2(actualHz / expectedHz))
  if (semitones <= 0.5) return 1
  return Math.max(0, 1 - (semitones - 0.5) / 2.5)
}

/** 伪影分：削波比 0 记 1，≥1% 记 0 */
export function artifactScore(clipRatio) {
  if (!Number.isFinite(clipRatio)) return null
  return Math.max(0, 1 - clipRatio / 0.01)
}

/** 响度匹配：与源差 ≤1dB 满分，≥6dB 记 0 */
export function loudnessMatch(candidateDbfs, sourceDbfs) {
  if (!Number.isFinite(candidateDbfs) || !Number.isFinite(sourceDbfs)) return null
  const diff = Math.abs(candidateDbfs - sourceDbfs)
  if (diff <= 1) return 1
  return Math.max(0, 1 - (diff - 1) / 5)
}
