/**
 * 运行状态注册表：单实例串行 + 状态查询 + 取消。
 * 进程内状态；持久化由 report.json 承担。
 */

const RUNS = new Map()

/** 同一时间只允许一个 running（GPU 单卡约束） */
export function canStart() {
  for (const job of RUNS.values()) if (job.status === 'running') return false
  return true
}

export function createRun(runId, meta = {}) {
  const job = {
    runId,
    status: 'planned',
    stage: null,
    progress: 0,
    startedAt: null,
    updatedAt: new Date().toISOString(),
    cancelled: false,
    error: null,
    ...meta,
  }
  RUNS.set(runId, job)
  return job
}

export function startRun(runId) {
  const job = RUNS.get(runId)
  if (!job) return null
  job.status = 'running'
  job.startedAt = new Date().toISOString()
  job.updatedAt = job.startedAt
  return job
}

export function setStage(runId, stage, progress) {
  const job = RUNS.get(runId)
  if (!job) return null
  job.stage = stage
  if (Number.isFinite(progress)) job.progress = progress
  job.updatedAt = new Date().toISOString()
  return job
}

export function finishRun(runId, status, error = null) {
  const job = RUNS.get(runId)
  if (!job) return null
  job.status = status
  job.error = error
  job.progress = status === 'succeeded' ? 100 : job.progress
  job.updatedAt = new Date().toISOString()
  return job
}

export function getRun(runId) {
  return RUNS.get(runId) ?? null
}

export function listRuns() {
  return [...RUNS.values()].sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
}

/** 取消：只置标记，由执行器在步骤边界检查并停止 */
export function cancelRun(runId) {
  const job = RUNS.get(runId)
  if (!job) return null
  if (job.status === 'succeeded' || job.status === 'failed') return job
  job.cancelled = true
  job.status = 'stopping'
  job.updatedAt = new Date().toISOString()
  return job
}

export function isCancelled(runId) {
  return Boolean(RUNS.get(runId)?.cancelled)
}

export function resetRuns() {
  RUNS.clear()
}
