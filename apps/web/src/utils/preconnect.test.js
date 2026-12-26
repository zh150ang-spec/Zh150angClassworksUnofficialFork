import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 跨源预热（preconnect）单测。
 *
 * 约定：只预热「已配置的云端 KV 源站」，未配置首启 / 本地模式 / 同源都不得插入标签，
 * 且同一 origin 只预热一次。
 */
const { mockValues } = vi.hoisted(() => ({ mockValues: {} }))

vi.mock('@/utils/settings', () => ({
  getSetting: (key) => mockValues[key],
}))

const { resolveOrigin, preconnect, preconnectCloudServer, resetPreconnectCache } =
  await import('@/utils/preconnect')

const APP_ORIGIN = 'https://zh150ang-spec.github.io'

let appended

const nodesByRel = (rel) => appended.filter((node) => node.rel === rel)

const resetSettings = (values) => {
  for (const key of Object.keys(mockValues)) delete mockValues[key]
  Object.assign(mockValues, values)
}

beforeEach(() => {
  appended = []
  resetPreconnectCache()
  vi.stubGlobal('window', { location: { origin: APP_ORIGIN } })
  vi.stubGlobal('document', {
    head: { appendChild: (node) => appended.push(node) },
    createElement: (tag) => ({ tagName: tag.toUpperCase() }),
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('resolveOrigin', () => {
  it('把带路径的地址归一化为 origin', () => {
    expect(resolveOrigin('https://kv-service.wuyuan.dev/kv/foo')).toBe(
      'https://kv-service.wuyuan.dev',
    )
  })

  it('相对地址按页面 origin 解析，得到同源 origin', () => {
    expect(resolveOrigin('/api', APP_ORIGIN)).toBe(APP_ORIGIN)
  })

  it('非 http(s) 协议、空值、非法地址返回空串', () => {
    expect(resolveOrigin('ws://kv.example/ws')).toBe('')
    expect(resolveOrigin('wss://kv.example/ws')).toBe('')
    expect(resolveOrigin('')).toBe('')
    expect(resolveOrigin('http://[bad')).toBe('')
  })
})

describe('preconnect', () => {
  it('跨源地址：插入带 crossorigin=anonymous 的 preconnect 和 dns-prefetch', () => {
    expect(preconnect('https://kv.example.com/kv?x=1')).toBe(true)
    const pre = nodesByRel('preconnect')
    expect(pre).toHaveLength(1)
    expect(pre[0].href).toBe('https://kv.example.com')
    expect(pre[0].crossOrigin).toBe('anonymous')
    const dns = nodesByRel('dns-prefetch')
    expect(dns).toHaveLength(1)
    expect(dns[0].href).toBe('//kv.example.com')
  })

  it('同源地址不插入任何标签（连接本来就在复用）', () => {
    expect(preconnect(APP_ORIGIN)).toBe(false)
    expect(preconnect('/assets/app.js')).toBe(false)
    expect(appended).toHaveLength(0)
  })

  it('同一 origin 只预热一次（不同路径/重复调用均跳过）', () => {
    expect(preconnect('https://kv.example.com/a')).toBe(true)
    expect(preconnect('https://kv.example.com/b/c')).toBe(false)
    expect(nodesByRel('preconnect')).toHaveLength(1)
  })

  it('没有 DOM 环境（SSR / 提前调用）时安全返回 false', () => {
    vi.unstubAllGlobals()
    vi.stubGlobal('window', { location: { origin: APP_ORIGIN } })
    expect(preconnect('https://kv.example.com')).toBe(false)
  })
})

describe('preconnectCloudServer：只预热已配置的云端源站', () => {
  it('首次启动未配置（dual-cloud 无 Token）：不碰上游，不插标签', () => {
    resetSettings({
      'server.provider': 'dual-cloud',
      'server.kvToken': '',
      'server.siteKey': '',
    })
    expect(preconnectCloudServer()).toBe(false)
    expect(appended).toHaveLength(0)
  })

  it('本地模式（kv-local）：不插标签', () => {
    resetSettings({ 'server.provider': 'kv-local', 'server.kvToken': '', 'server.siteKey': '' })
    expect(preconnectCloudServer()).toBe(false)
    expect(appended).toHaveLength(0)
  })

  it('已配置的 dual-cloud：预热官方云源站', () => {
    resetSettings({
      'server.provider': 'dual-cloud',
      'server.kvToken': 'tok_123',
      'server.siteKey': '',
    })
    expect(preconnectCloudServer()).toBe(true)
    expect(nodesByRel('preconnect')[0].href).toBe('https://kv-service.wuyuan.dev')
  })

  it('kv-server：预热配置的自定义域名（自定义服务器跨源）', () => {
    resetSettings({
      'server.provider': 'kv-server',
      'server.kvToken': 'tok_123',
      'server.siteKey': '',
      'server.domain': 'https://kv.class.example.cn:8443/base',
    })
    expect(preconnectCloudServer()).toBe(true)
    const pre = nodesByRel('preconnect')
    expect(pre).toHaveLength(1)
    expect(pre[0].href).toBe('https://kv.class.example.cn:8443')
  })

  it('自定义域名与页面同源：不插标签', () => {
    resetSettings({
      'server.provider': 'kv-server',
      'server.kvToken': 'tok_123',
      'server.siteKey': '',
      'server.domain': APP_ORIGIN,
    })
    expect(preconnectCloudServer()).toBe(false)
    expect(appended).toHaveLength(0)
  })

  it('从待配置到配置完成（Token 出现后再次调用）：此时才预热', () => {
    resetSettings({ 'server.provider': 'dual-cloud', 'server.kvToken': '', 'server.siteKey': '' })
    expect(preconnectCloudServer()).toBe(false)
    mockValues['server.kvToken'] = 'tok_abc'
    expect(preconnectCloudServer()).toBe(true)
    expect(nodesByRel('preconnect')).toHaveLength(1)
  })
})

describe('接线守卫：启动与配置变更时机调用预热', () => {
  const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const mainJs = readFileSync(resolve(WEB_ROOT, 'src/main.js'), 'utf8')
  const indexVue = readFileSync(resolve(WEB_ROOT, 'src/pages/index.vue'), 'utf8')

  it('main.js 在应用挂载前就调用 preconnectCloudServer()', () => {
    const callAt = mainJs.indexOf('preconnectCloudServer()')
    const mountAt = mainJs.indexOf('app.mount(')
    expect(callAt).toBeGreaterThan(-1)
    expect(mountAt).toBeGreaterThan(callAt)
  })

  it('index.vue 的 updateSettings 会重新调用（覆盖首次配置完成与切换服务器）', () => {
    const updateAt = indexVue.indexOf('updateSettings() {')
    expect(updateAt).toBeGreaterThan(-1)
    const afterUpdate = indexVue.slice(updateAt, updateAt + 1200)
    expect(afterUpdate).toContain('preconnectCloudServer()')
  })
})
