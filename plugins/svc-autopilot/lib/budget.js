/**
 * 训练预算推导：按素材时长、质量、硬件与偏好动态计算，不给固定墙钟。
 */

import { BUDGET, PREFERENCE_CAP_HOURS } from './policy.js'

/**
 * @param {{
 *   analysis: import('./analysis.js').Analysis,
 *   preference: 'fast'|'balanced'|'best',
 *   maxHours: number,
 *   secondsPerStep: number,
 * }} input
 * @returns {{
 *   effectiveMinutes:number, qualityFactor:number, targetSteps:number,
 *   finalSteps:number, estimatedHours:number, budgetHours:number,
 *   preferenceCapHours:number, capped:boolean, secondsPerStep:number,
 *   degraded:boolean,
 * }}
 */
export function deriveBudget(input) {
  const { analysis, preference, maxHours, secondsPerStep } = input
  const agg = analysis.aggregate
  const effectiveMinutes = Math.max(0, agg.effectiveMinutes)
  const qualityFactor = deriveQualityFactor(agg)
  const rawSteps = Math.round(BUDGET.stepsPerMinute * effectiveMinutes * qualityFactor)
  const targetSteps = clamp(rawSteps, BUDGET.minSteps, BUDGET.maxSteps)
  const estimatedHours = (targetSteps * secondsPerStep * BUDGET.safetyFactor) / 3600
  const preferenceCapHours = PREFERENCE_CAP_HOURS[preference] ?? PREFERENCE_CAP_HOURS.balanced
  const budgetHours = Math.min(estimatedHours, maxHours, preferenceCapHours)
  const affordableSteps = Math.floor((budgetHours * 3600) / Math.max(secondsPerStep, 1e-6))
  const finalSteps = Math.max(0, Math.min(targetSteps, affordableSteps))
  return {
    effectiveMinutes: round2(effectiveMinutes),
    qualityFactor: round2(qualityFactor),
    targetSteps,
    finalSteps,
    estimatedHours: round2(estimatedHours),
    budgetHours: round2(budgetHours),
    preferenceCapHours,
    capped: finalSteps < targetSteps,
    secondsPerStep,
    degraded: Boolean(analysis.degraded),
  }
}

/**
 * 质量系数：好素材给更多步数，差素材收敛到保守值。
 * 分段线性，边界固定，便于测试与标定。
 */
export function deriveQualityFactor(agg) {
  let factor = 1
  if (agg.dnsmos.ovrl !== null) {
    if (agg.dnsmos.ovrl >= 3.5) factor += 0.2
    else if (agg.dnsmos.ovrl < 2.5) factor -= 0.3
  }
  if (agg.bandwidthLevel === 'dull' || agg.bandwidthLevel === 'bad') factor -= 0.2
  if (agg.clipRatio > 0.01) factor -= 0.2
  if (agg.silenceRatio > 0.4) factor -= 0.1
  return clamp(factor, 0.7, 1.3)
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value))
}

function round2(value) {
  return Math.round(value * 100) / 100
}
