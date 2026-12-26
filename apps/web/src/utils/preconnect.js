import { isCloudProvider, needsCloudSetup } from '@/utils/cloudConfig'
import { getEffectiveServerUrl } from '@/utils/serverRotation'

/**
 * 跨源连接预热（preconnect / dns-prefetch）。
 *
 * 只预热「已配置的云端 KV 源站」：
 * - 同源不预热（连接本来就在复用）；
 * - 未完成云端配置不预热（首次启动不得触碰默认上游）；
 * - 本地模式没有远端；
 * - 按 origin 去重，重复调用不会堆标签。
 *
 * 不在 index.html 里静态写死默认 KV 域名：那会让首启未配置时也对上游建连，
 * 且服务器地址可配置，静态标签对改过域名的人只会浪费连接。
 */

const preconnected = new Set()

/**
 * 把 URL 归一化为 http(s) origin；非法或非 http(s) 协议返回 ''。
 * @param {string} url
 * @param {string} [base] 相对地址的基准，缺省取当前页面 origin
 */
export function resolveOrigin(url, base) {
  if (!url) return ''
  const fallbackBase = base ?? (typeof window !== 'undefined' ? window.location.origin : undefined)
  try {
    const parsed = new URL(url, fallbackBase)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
    return parsed.origin
  } catch {
    return ''
  }
}

/**
 * 对跨源地址插入 preconnect（外加 dns-prefetch 兜底）。
 * crossOrigin 默认 anonymous，对应 axios 的无凭据 CORS 请求；不带这个属性 Chrome 会另开连接，预热就白做了。
 * @returns {boolean} 是否真的插入了标签
 */
export function preconnect(url, { crossOrigin = true } = {}) {
  if (typeof document === 'undefined' || !document.head) return false
  const origin = resolveOrigin(url)
  if (!origin) return false
  if (typeof window !== 'undefined' && origin === window.location.origin) return false
  if (preconnected.has(origin)) return false
  preconnected.add(origin)

  const dnsPrefetch = document.createElement('link')
  dnsPrefetch.rel = 'dns-prefetch'
  dnsPrefetch.href = `//${new URL(origin).host}`
  document.head.appendChild(dnsPrefetch)

  const link = document.createElement('link')
  link.rel = 'preconnect'
  link.href = origin
  if (crossOrigin) link.crossOrigin = 'anonymous'
  document.head.appendChild(link)
  return true
}

/**
 * 预热当前生效的云端 KV 源站。
 * 应用启动最早时机（main.js）调用一次；首次配置完成或切换服务器后由首页 updateSettings 再次调用。
 * @returns {boolean} 是否真的插入了标签
 */
export function preconnectCloudServer() {
  if (!isCloudProvider()) return false
  if (needsCloudSetup()) return false
  return preconnect(getEffectiveServerUrl())
}

/** 仅供单元测试重置去重状态 */
export function resetPreconnectCache() {
  preconnected.clear()
}
