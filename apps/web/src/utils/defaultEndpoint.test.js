/**
 * 默认服务端与心跳端点的静态守卫。
 *
 * 背景（2026-12-06 实机复测）：a5977fd 依据「备站已废弃」的判断，把默认 KV 域名从
 * kv-service.wuyuan.dev 改成了 kv-service.houlang.cloud。实测后者只挂着未配置站点的
 * openresty：/check 与 /kv/_info 全 404、OPTIONS 预检 405 且无 Access-Control-Allow-Origin，
 * 浏览器直接报 CORS 失败；而 wuyuan.dev 用真实 token 取 /kv/_info 返回 200。
 *
 * 这些断言防止有人再把域名改回去，或把心跳改回需要 token 的 /kv/_info。
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPO_ROOT = resolve(WEB_ROOT, '../..')

const read = (relative) => readFileSync(join(REPO_ROOT, relative), 'utf8')

/** 去掉整行注释与块注释，只留真正会被执行的代码 */
const stripComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .join('\n')

const walk = (dir) => {
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === 'dist' || name === 'node_modules' || name === 'docs' || name.startsWith('.'))
      continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.(js|vue|mjs)$/.test(name) && !name.endsWith('.test.js')) out.push(full)
  }
  return out
}

const sourceFiles = [
  ...walk(join(REPO_ROOT, 'apps/web/src')),
  ...walk(join(REPO_ROOT, 'packages/shared')),
]

describe('默认服务端与心跳端点守卫', () => {
  it('shared 常量指向实机可用的默认 KV 域名', () => {
    expect(read('packages/shared/constants.js')).toContain(
      "export const DEFAULT_KV_SERVER = 'https://kv-service.wuyuan.dev'",
    )
  })

  it('源码里不得再出现无后端的 kv-service.houlang.cloud（负向：改回去即失败）', () => {
    const offenders = sourceFiles.filter((file) =>
      stripComments(readFileSync(file, 'utf8')).includes('kv-service.houlang.cloud'),
    )
    expect(offenders).toEqual([])
  })

  it('心跳打的是 /check，而不是 /kv/_info', () => {
    const app = stripComments(read('apps/web/src/App.vue'))
    const heartbeatLine = app.split('\n').find((line) => line.includes('baseUrl.replace'))
    expect(heartbeatLine).toBeDefined()
    expect(heartbeatLine).toContain("'/check'")
    expect(heartbeatLine).not.toContain('/kv/_info')
  })

  it('心跳用裸 fetch 且不带自定义头（否则会触发 CORS 预检）', () => {
    const networkStatus = stripComments(read('apps/web/src/utils/networkStatus.js'))
    expect(networkStatus).toContain('fetch(heartbeatUrl')
    expect(networkStatus).not.toContain('x-app-token')
  })
})
