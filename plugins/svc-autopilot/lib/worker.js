/**
 * worker 进程边界：调用 svc_bridge CLI 并解析 JSON 结果。
 * 这是本模块唯一的进程副作用；测试注入 runner 时不 spawn。
 */

import { spawn as nodeSpawn } from 'node:child_process'

export class WorkerError extends Error {
  constructor(message, { code = 'AUT-1002', detail = '', stderrTail = '' } = {}) {
    super(message)
    this.name = 'WorkerError'
    this.code = code
    this.detail = detail
    this.stderrTail = stderrTail
  }
}

/**
 * @param {{
 *   python: string,
 *   workerModule: string,
 *   args: string[],
 *   timeoutMs?: number,
 *   spawn?: typeof nodeSpawn,
 *   env?: Record<string,string>,
 * }} options
 * @returns {Promise<{json: any, stderrTail: string}>}
 */
export function runWorker(options) {
  const {
    python,
    workerModule,
    args,
    timeoutMs = 120_000,
    spawn = nodeSpawn,
    env = {},
  } = options

  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-m', 'svc_bridge', ...args], {
      cwd: workerModule,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...env },
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill?.('SIGKILL')
      reject(new WorkerError('worker 调用超时', { detail: `${timeoutMs}ms`, stderrTail: tail(stderr) }))
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new WorkerError('worker 启动失败', { detail: error.message }))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        reject(new WorkerError('worker 退出码非零', { detail: String(code), stderrTail: tail(stderr) }))
        return
      }
      try {
        resolve({ json: parseLastJson(stdout), stderrTail: tail(stderr) })
      } catch (error) {
        reject(new WorkerError('worker 输出无法解析', { detail: error.message, stderrTail: tail(stderr) }))
      }
    })
  })
}

/** 取 stdout 中最后一个可解析的 JSON 对象（前面可能有日志行） */
export function parseLastJson(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index])
      if (value && typeof value === 'object') return value
    } catch {
      // 继续往前找
    }
  }
  throw new Error('no JSON object in output')
}

function tail(text, max = 2000) {
  return text.length <= max ? text : text.slice(-max)
}
