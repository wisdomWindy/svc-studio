/**
 * 场景判定：AI 依据用户需求与素材共同判定，结果与证据写入 plan。
 * 不要求用户手选；置信度不足时回落 generic。
 */

/** 判定阈值 */
export const SCENARIO_CONFIDENCE_GAP = 0.15

/** 场景信号权重 */
const SIGNALS = Object.freeze({
  goalProvided: 1,
  targetWithAccompaniment: { cover: 0.5 },
  sustainedHigh: { cover: 0.3, dub: -0.2 },
  sustainedLow: { dub: 0.3, cover: -0.1 },
  coverWords: { cover: 0.4 },
  dubWords: { dub: 0.4 },
  shortMaterial: { trial: 0.3 },
})

const COVER_PATTERN = /翻唱|唱歌|cover/i
const DUB_PATTERN = /配音|台词|朗读|对白|dub/i

/**
 * @param {{
 *   goal?: 'cover'|'dub'|'trial',
 *   text?: string,
 *   hasTarget: boolean,
 *   targetHasAccompaniment?: boolean,
 *   analysis: import('./analysis.js').Analysis,
 * }} input
 * @returns {{name:'cover'|'dub'|'trial'|'generic', confidence:'high'|'low', evidence:string[]}}
 */
export function classifyScenario(input) {
  const { goal, text = '', hasTarget, targetHasAccompaniment = false, analysis } = input
  const evidence = []

  if (goal && goal !== 'trial') {
    evidence.push(`用户显式指定目标场景：${goal}`)
    return { name: goal, confidence: 'high', evidence }
  }
  if (goal === 'trial') {
    evidence.push('用户显式指定为试音')
    return { name: 'trial', confidence: 'high', evidence }
  }

  /** @type {Record<string, number>} */
  const scores = { cover: 0, dub: 0, trial: 0 }

  if (hasTarget && targetHasAccompaniment) {
    scores.cover += SIGNALS.targetWithAccompaniment.cover
    evidence.push('存在带伴奏的目标文件')
  }

  const sustained = analysis?.aggregate?.sustainedRatio
  if (typeof sustained === 'number') {
    if (sustained >= 0.55) {
      scores.cover += SIGNALS.sustainedHigh.cover
      scores.dub += SIGNALS.sustainedHigh.dub
      evidence.push(`持续发声比例 ${sustained.toFixed(2)} ≥ 0.55（偏歌唱）`)
    } else if (sustained < 0.35) {
      scores.dub += SIGNALS.sustainedLow.dub
      scores.cover += SIGNALS.sustainedLow.cover
      evidence.push(`持续发声比例 ${sustained.toFixed(2)} < 0.35（偏说话）`)
    }
  }

  if (COVER_PATTERN.test(text)) {
    scores.cover += SIGNALS.coverWords.cover
    evidence.push('需求文案包含翻唱类关键词')
  }
  if (DUB_PATTERN.test(text)) {
    scores.dub += SIGNALS.dubWords.dub
    evidence.push('需求文案包含配音类关键词')
  }

  const minutes = analysis?.aggregate?.totalSeconds ? analysis.aggregate.totalSeconds / 60 : 0
  if (minutes > 0 && minutes < 6) {
    scores.trial += SIGNALS.shortMaterial.trial
    evidence.push(`素材仅 ${minutes.toFixed(1)} 分钟（偏试音）`)
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1])
  const [bestName, bestScore] = ranked[0]
  const secondScore = ranked[1]?.[1] ?? 0
  if (bestScore <= 0) {
    return { name: 'generic', confidence: 'low', evidence: ['没有足够信号判定场景'] }
  }
  if (bestScore - secondScore < SCENARIO_CONFIDENCE_GAP) {
    evidence.push(`场景得分接近（${bestName}:${bestScore.toFixed(2)} vs 次高:${secondScore.toFixed(2)}），回落通用档`)
    return { name: 'generic', confidence: 'low', evidence }
  }
  return { name: /** @type {'cover'|'dub'|'trial'} */ (bestName), confidence: 'high', evidence }
}
