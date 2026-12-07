/**
 * 决策引擎的单一事实来源：阈值、权重、上限、默认配置。
 * 所有业务常量只在这里定义，其它模块只引用，不重复写数字。
 */

export const POLICY_VERSION = '1.0.0'

/** 可用性门禁阈值（PRD §9.2.1） */
export const GATE = Object.freeze({
  minEffectiveMinutes: 5,
  maxSilenceRatio: 0.7,
  maxClipRatio: 0.05,
  minVoicedRatio: 0.05,
  minBandwidthHz: 2000,
  minOvrl: 1.8,
  warnOvrl: 2.3,
  /** 清洗能否提升带宽：当前没有可靠的"清洗后带宽"预测，默认不可提升 */
  cleanCanImproveBandwidth: false,
  /** 重复片段无法可靠检测时的保守折扣 */
  dedupFactor: 0.9,
})

/** 可懂度 CER 的权重：启用时按比例压缩其余维度 */
export const CER_WEIGHT = 0.15

/** 场景权重档（PRD §9.6.2），每档和为 1 */
export const WEIGHTS = Object.freeze({
  cover: Object.freeze({ ovrl: 0.3, bak: 0.15, bandwidth: 0.15, f0: 0.25, loudness: 0.05, artifact: 0.1 }),
  // dub 档六项相加 0.85，另留 0.15 给可懂度 CER（启用时即为完整权重）
  dub: Object.freeze({ ovrl: 0.3, bak: 0.2, bandwidth: 0.1, f0: 0.1, loudness: 0.1, artifact: 0.05, cer: CER_WEIGHT }),
  trial: Object.freeze({ ovrl: 0.35, bak: 0.15, bandwidth: 0.1, f0: 0.2, loudness: 0.1, artifact: 0.1 }),
  generic: Object.freeze({ ovrl: 0.35, bak: 0.2, bandwidth: 0.15, f0: 0.15, loudness: 0.1, artifact: 0.05 }),
})


/** 质量偏好对应的训练预算上限（小时） */
export const PREFERENCE_CAP_HOURS = Object.freeze({ fast: 2, balanced: 6, best: 12 })

/** 训练步数推导常数（PRD §9.4.1） */
export const BUDGET = Object.freeze({
  stepsPerMinute: 600,
  minSteps: 4000,
  maxSteps: 40000,
  safetyFactor: 1.3,
  defaultSecondsPerStep: 0.35,
  earlyStopPatience: 3,
})

/** 候选矩阵轴（PRD §9.5） */
export const CANDIDATE_AXES = Object.freeze({
  noiseScale: Object.freeze([0.1, 0.3, 0.6]),
  kStep: Object.freeze([100, 200]),
  clusterRatio: Object.freeze([0, 0.5, 0.8]),
})

/** 切片参数（秒） */
export const SLICE = Object.freeze({ cover: [6, 12], other: [4, 8] })

/** 分离引擎顺序（PRD §9.2） */
export const ENGINE_ORDER = Object.freeze(['roformer', 'mdx23c', 'demucs'])

/** 底座变体映射（与 src-tauri/src/commands/train.rs 保持一致） */
export function baseVariant({ tiny, volEmb }) {
  if (tiny) return 'tiny/vec768l12_vol_emb'
  if (volEmb) return 'vec768l12/vol_emb'
  return 'vec768l12'
}

/** 默认配置；插件 config 会覆盖 */
export const DEFAULT_CONFIG = Object.freeze({
  dataRoot: '',
  runtimePython: '',
  workerModule: '',
  device: 'cuda',
  maxCandidates: 6,
  qualityPreference: 'balanced',
  maxHours: 8,
  scoring: 'auto',
  whisper: 'auto',
  weights: 'auto',
  delivery: 'both',
  allowDestructive: false,
  budgetMinutes: 480,
  gpuVramGb: 8,
  secondsPerStep: BUDGET.defaultSecondsPerStep,
  ffmpegPath: '',
  upstreamDir: '',
  pretrainDir: '',
  autoBootstrap: true,
  spk: 'spk',
})

/**
 * 取某个场景的权重；启用 CER 时压缩其余维度。
 * @param {string} scenario
 * @param {boolean} cerEnabled
 * @returns {Record<string, number>}
 */
export function weightsFor(scenario, cerEnabled = false) {
  const base = WEIGHTS[scenario] ?? WEIGHTS.generic
  const baseCer = base.cer ?? 0
  /** @type {Record<string, number>} */
  const out = {}
  for (const [key, value] of Object.entries(base)) {
    if (key === 'cer') continue
    out[key] = value
  }

  if (cerEnabled) {
    if (baseCer > 0) {
      out.cer = baseCer
    } else {
      const scale = 1 - CER_WEIGHT
      for (const key of Object.keys(out)) out[key] = out[key] * scale
      out.cer = CER_WEIGHT
    }
  } else {
    // 关闭 CER 时把原 CER 配额按比例还给其余维度
    const scale = baseCer > 0 ? 1 / (1 - baseCer) : 1
    for (const key of Object.keys(out)) out[key] = out[key] * scale
    out.cer = 0
  }

  for (const key of Object.keys(out)) out[key] = round3(out[key])
  // 逐项四舍五入会产生 ±0.001 的漂移：把残差补到 ovrl，保证和恰好为 1
  const drift = round3(1 - weightSum(out))
  if (drift !== 0) out.ovrl = round3(out.ovrl + drift)
  return out
}

/** 保留 3 位小数，避免浮点误差让权重和偏离 1 */
export function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** 权重和（用于断言与报告） */
export function weightSum(weights) {
  return round3(Object.values(weights).reduce((sum, value) => sum + value, 0))
}

/** 笛卡尔积生成候选矩阵，按 maxCandidates 截断 */
export function candidateMatrix(maxCandidates) {
  /** @type {Array<{noiseScale:number,kStep:number,clusterRatio:number}>} */
  const matrix = []
  for (const noiseScale of CANDIDATE_AXES.noiseScale) {
    for (const kStep of CANDIDATE_AXES.kStep) {
      for (const clusterRatio of CANDIDATE_AXES.clusterRatio) {
        matrix.push({ noiseScale, kStep, clusterRatio })
      }
    }
  }
  return matrix.slice(0, Math.max(1, maxCandidates))
}
