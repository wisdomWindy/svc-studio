/**
 * plan.json 的组装与原子写入。唯一允许写盘的模块。
 */

import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { POLICY_VERSION, weightSum } from './policy.js'

const PLAN_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/

/** 生成可安全用于目录名的 planId */
export function makePlanId(now = Date.now(), random = Math.random()) {
  const suffix = Math.floor(random * 1e6).toString(36).padStart(4, '0')
  return `p-${now.toString(36)}-${suffix}`
}

export function assertSafePlanId(planId) {
  if (!PLAN_ID_PATTERN.test(planId)) {
    const error = new Error(`非法 planId：${planId}`)
    error.code = 'AUT-1004'
    throw error
  }
}

/**
 * @param {{
 *   analysis: import('./analysis.js').Analysis,
 *   scenario: {name:string,confidence:string,evidence:string[]},
 *   weights: Record<string, number>,
 *   budget: object,
 *   stages: {dataset:object,preprocess:object,inference:object},
 *   decisions: object[],
 *   config: object,
 *   planId: string,
 * }} input
 */
export function buildPlan(input) {
  const { analysis, scenario, weights, budget, stages, decisions, config, planId } = input
  const sum = weightSum(weights)
  if (Math.abs(sum - 1) > 0.001) {
    const error = new Error(`权重和必须为 1，当前 ${sum}`)
    error.code = 'AUT-1005'
    throw error
  }
  return {
    schema: 'svc-autopilot/plan@1',
    planId,
    policyVersion: POLICY_VERSION,
    scenario,
    weights,
    budget,
    stages,
    decisions,
    config: {
      dataRoot: config.dataRoot,
      device: config.device,
      maxCandidates: config.maxCandidates,
      qualityPreference: config.qualityPreference,
      maxHours: config.maxHours,
      whisper: config.whisper,
      weights: config.weights,
      delivery: config.delivery,
    },
    degraded: analysis.degraded,
    skippedRules: analysis.skippedRules,
    createdAt: new Date().toISOString(),
  }
}

/** 计算本计划的输出目录 */
export function planDir(dataRoot, planId) {
  assertSafePlanId(planId)
  return join(dataRoot, 'autopilot', planId)
}

/**
 * 写 analysis.json 与 plan.json（tmp + rename，原子）。
 * @returns {Promise<{dir:string, analysisPath:string, planPath:string}>}
 */
export async function writePlanArtifacts({ dataRoot, planId, analysis, plan }) {
  const dir = planDir(dataRoot, planId)
  await mkdir(dir, { recursive: true })
  const analysisPath = join(dir, 'analysis.json')
  const planPath = join(dir, 'plan.json')
  await atomicJson(analysisPath, analysis)
  if (plan) await atomicJson(planPath, plan)
  return { dir, analysisPath, planPath }
}

async function atomicJson(path, value) {
  const tmp = `${path}.tmp`
  await mkdir(dirname(path), { recursive: true })
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}
