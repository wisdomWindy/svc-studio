/** ffmpeg 转换适配器：供交付阶段注入使用。 */

import { spawn } from 'node:child_process'

export function convertWithFfmpeg(ffmpegPath) {
  return (input, output, format, bitDepth) =>
    new Promise((resolve, reject) => {
      const codec = format === 'flac' ? ['-c:a', 'flac'] : ['-c:a', 'pcm_s16le']
      const depth = format === 'flac' ? ['-sample_fmt', bitDepth === 24 ? 's32' : 's16'] : []
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, ...codec, ...depth, output]
      const child = spawn(ffmpegPath || 'ffmpeg', args, { windowsHide: true })
      let stderr = ''
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-300)}`))
      })
    })
}
