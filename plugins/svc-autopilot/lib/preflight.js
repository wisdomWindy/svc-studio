/**
 * 启动前检查：跑 worker 的 doctor，能自动修复的自动修复，修不好就明确报缺什么。
 *
 * 自动下载范围（与 worker 能力一致）：
 * - 清洗模型（dereverb/deharmony/denoise）：`dataset ensure-models`
 * 其余项（运行时、底模、ffmpeg、GPU）没有下载源，只能报告 doctor 的 fix 文案。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { bootstrap } from './bootstrap.js'
import { ensurePretrain, variantForPlan } from './pretrain.js'
import { runWorker } from './worker.js'

/** 这些 doctor 项没有自动下载源，缺了必须人工补 */
const NON_REPAIRABLE = new Set(['python', 'torch', 'cuda', 'gpu', 'ffmpeg', 'disk', 'upstream'])

/** 常见安装目录（按优先级） */
export function installCandidates() {
  const env = process.env
  const list = [
    env.SVCSTUDIO_INSTALL?.trim(),
    'D:\\program\\svcstudio\\SVC Studio',
    join(env.LOCALAPPDATA ?? '', 'Programs', 'svc-studio'),
    join(env.ProgramFiles ?? '', 'SVC Studio'),
    join(env['ProgramFiles(x86)'] ?? '', 'SVC Studio'),
  ]
  return list.filter(Boolean)
}

/** 探测已安装的 SVC Studio，返回可用的路径补丁；探测不到返回 null */
export function discoverInstall(candidates = installCandidates()) {
  for (const root of candidates) {
    const python = join(root, 'data', 'runtime', 'python.exe')
    if (!existsSync(python)) continue
    return {
      installRoot: root,
      dataRoot: join(root, 'data'),
      runtimePython: python,
      workerModule: join(root, 'data', 'runtime', 'worker'),
      ffmpegPath: join(root, 'resources', 'bin', 'ffmpeg.exe'),
      upstreamDir: join(root, 'resources', 'upstream'),
      pretrainDir: join(root, 'resources', 'pretrain'),
    }
  }
  return null
}

/** 跑 doctor 并解析 */
export async function runDoctor({ config, runner = runWorker }) {
  const { json } = await runner({
    python: config.runtimePython,
    workerModule: config.workerModule,
    args: [
      'doctor',
      '--json',
      '--data-root',
      config.dataRoot,
      '--pretrain-dir',
      config.pretrainDir ?? join(config.dataRoot, 'pretrain'),
    ],
    timeoutMs: 120_000,
    env: config.workerEnv ?? {},
  })
  return json
}

/** 提取缺失项（state 不是 pass） */
export function missingItems(doctor) {
  const items = Array.isArray(doctor?.items) ? doctor.items : []
  return items
    .filter((item) => item.state !== 'pass')
    .map((item) => ({
      id: item.id,
      state: item.state,
      message: item.message,
      cause: item.cause ?? '',
      fix: item.fix ?? '',
      blocking: Boolean(item.blocking),
    }))
}

/** 自动修复：目前只覆盖清洗模型 */
export async function repairMissing({ config, runner = runWorker, missing }) {
  const repaired = []
  const needsClean = missing.some((item) => item.id === 'clean-models' || item.id === 'vocoder' || item.id === 'encoder')
  if (needsClean) {
    try {
      await runner({
        python: config.runtimePython,
        workerModule: config.workerModule,
        args: ['dataset', 'ensure-models', '--root', config.dataRoot, '--steps', 'dereverb,deharmony,denoise'],
        timeoutMs: 30 * 60_000,
        env: config.workerEnv ?? {},
      })
      repaired.push('clean-models')
    } catch {
      // 下载失败留给复检报告
    }
  }
  return repaired
}

/**
 * 启动前检查。
 * @returns {Promise<{ok:boolean, code?:string, config:any, missing:any[], repaired:string[], doctor:any}>}
 */
export async function preflight({ config, runner = runWorker, repair = true, plan = null, downloadPretrain = true }) {
  let effective = { ...config }
  if (!existsSync(effective.runtimePython ?? '')) {
    const discovered = discoverInstall()
    if (discovered) {
      // 运行时路径本身不存在时，以探测到的安装为准（否则等于没探测）
      effective = { ...effective, ...discovered, installRoot: discovered.installRoot }
    } else if (effective.autoBootstrap === true) {
      // 没有安装 SVC Studio：按需自举 runtime / upstream / ffmpeg
      const boot = await bootstrap({ config: effective })
      if (!boot.ok) {
        return {
          ok: false,
          code: boot.code ?? 'AUT-1007',
          config: effective,
          missing: [{ id: 'bootstrap', state: 'fail', message: boot.error ?? '自举失败', fix: '检查网络后重试，或先安装 SVC Studio' }],
          repaired: [],
          doctor: null,
        }
      }
      effective = { ...effective, ...boot.paths }
    }
  }

  let doctor
  try {
    doctor = await runDoctor({ config: effective, runner })
  } catch (error) {
    return {
      ok: false,
      code: 'AUT-1006',
      config: effective,
      missing: [{ id: 'runtime', state: 'fail', message: error?.message ?? 'doctor 无法执行', fix: '检查 runtimePython / workerModule 配置' }],
      repaired: [],
      doctor: null,
    }
  }

  let missing = missingItems(doctor)
  let repaired = []
  if (repair && missing.length > 0) {
    repaired = await repairMissing({ config: effective, runner, missing })
    if (repaired.length > 0) {
      doctor = await runDoctor({ config: effective, runner }).catch(() => doctor)
      missing = missingItems(doctor)
    }
  }

  const blocking = missing.filter((item) => item.blocking || !NON_REPAIRABLE.has(item.id))
  if (missing.length > 0) {
    return { ok: false, code: 'AUT-1006', config: effective, missing, repaired, doctor }
  }

  // 底模：有 plan 时按 plan 的变体下载；没有 plan 时只报状态，不在 plan 阶段白下 400MB
  let pretrain = null
  if (downloadPretrain && plan) {
    pretrain = await ensurePretrain({ config: effective, variants: variantForPlan(plan) })
    if (!pretrain.ok) {
      missing = pretrain.failed.map((item) => ({
        id: 'pretrain',
        state: 'fail',
        message: item.error,
        fix: '检查网络或手动放置底模到 pretrain/sovits44k',
        blocking: true,
      }))
      return { ok: false, code: 'AUT-1006', config: effective, missing, repaired, doctor, pretrain }
    }
  }
  return { ok: true, config: effective, missing: [], repaired, doctor, blocking, pretrain }
}

/** 给工具返回的简短缺失摘要 */
export function summarizeMissing(missing) {
  return missing.map((item) => ({ id: item.id, message: item.message, fix: item.fix }))
}
