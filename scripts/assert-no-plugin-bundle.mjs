#!/usr/bin/env node
/**
 * 门禁：安装包不得包含 DSH 插件。
 *
 * 插件（plugins/svc-autopilot）是独立发布、独立安装到 DSH profile 的，
 * 不能进 NSIS 安装包。此脚本在 `npm run check` 里跑，防止有人为了省事把
 * `resources/plugins/**` 或 `plugins/**` 加进 bundle.resources。
 *
 * 用法：node scripts/assert-no-plugin-bundle.mjs [--config <tauri.conf.json>]
 */

import { readFileSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argIndex = process.argv.indexOf('--config')
const configPath = argIndex > -1 ? resolve(process.argv[argIndex + 1]) : join(root, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json')

const problems = []

let config
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'))
} catch (error) {
  console.error(`无法读取 bundle 配置：${configPath}\n${error.message}`)
  process.exit(2)
}

const resources = config?.bundle?.resources ?? []
for (const entry of resources) {
  if (/plugin/i.test(entry)) problems.push(`bundle.resources 含插件路径：${entry}`)
}

const forbiddenDirs = [
  join(root, 'resources', 'plugins'),
  join(root, 'src-tauri', 'resources', 'plugins'),
]
for (const dir of forbiddenDirs) {
  if (existsSync(dir)) problems.push(`打包资源目录里存在插件副本：${dir}`)
}

const forbiddenFiles = [
  join(root, 'resources', 'svc-autopilot', 'cordis.patch.yml'),
  join(root, 'src-tauri', 'resources', 'svc-autopilot', 'cordis.patch.yml'),
]
for (const file of forbiddenFiles) {
  if (existsSync(file)) problems.push(`打包资源里存在插件清单：${file}`)
}

if (problems.length > 0) {
  console.error('RESULT FAIL：插件不应进入安装包')
  for (const problem of problems) console.error(` - ${problem}`)
  process.exit(1)
}

console.log(`RESULT PASS：bundle.resources 共 ${resources.length} 项，未包含插件（config: ${configPath}）`)
