/**
 * 真实环境 preflight 冒烟：doctor + 自动探测安装目录。
 * 用法：node scripts/smoke-preflight.mjs [dataRoot]
 */

import { preflight } from '../lib/preflight.js'

const config = {
  dataRoot: process.argv[2] ?? '',
  runtimePython: 'D:/__missing__/python.exe',
  workerModule: 'D:/__missing__/worker',
  pretrainDir: '',
  workerEnv: { SVCSTUDIO_DNSMOS_DIR: '' },
}

const result = await preflight({ config, repair: false })
console.log(JSON.stringify({
  ok: result.ok,
  code: result.code ?? null,
  installRoot: result.config.installRoot ?? null,
  dataRoot: result.config.dataRoot,
  runtimePython: result.config.runtimePython,
  missing: result.missing.map((item) => ({ id: item.id, state: item.state, message: item.message })),
  items: result.doctor?.items?.length ?? 0,
}, null, 2))
