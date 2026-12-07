/** 测试用的 analysis 构造器：默认是一份"健康素材"。 */

export function analysis(overrides = {}) {
  const base = {
    schema: 'svc-autopilot/analysis@1',
    sources: [
      {
        path: 'a.wav',
        seconds: 600,
        sampleRate: 44100,
        channels: 1,
        silenceRatio: 0.1,
        clipRatio: 0.01,
        dnsmos: { ovrl: 3.2, sig: 3.2, bak: 3.0 },
      },
    ],
    aggregate: {
      totalSeconds: 600,
      effectiveMinutes: 9,
      silenceRatio: 0.1,
      clipRatio: 0.01,
      dynamicRangeDb: 8,
      dnsmos: { ovrl: 3.2, sig: 3.2, bak: 3.0 },
      bandwidthHz: 8000,
      bandwidthLevel: 'good',
      sustainedRatio: 0.6,
      f0MedianHz: 300,
      voicedRatio: 0.5,
      hasAccompaniment: false,
      cleaned: false,
    },
    degraded: false,
    skippedRules: [],
    collectedAt: '2026-12-07T00:00:00.000Z',
  }
  return { ...base, ...overrides, aggregate: { ...base.aggregate, ...(overrides.aggregate ?? {}) } }
}

export function config(overrides = {}) {
  return {
    dataRoot: '',
    runtimePython: 'python',
    workerModule: '.',
    device: 'cuda',
    maxCandidates: 6,
    qualityPreference: 'balanced',
    maxHours: 8,
    whisper: 'auto',
    weights: 'auto',
    delivery: 'both',
    gpuVramGb: 8,
    secondsPerStep: 0.35,
    ...overrides,
  }
}
