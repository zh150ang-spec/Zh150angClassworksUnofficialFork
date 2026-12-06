/**
 * 官方 KV v1 端点封装。
 *
 * 只有这个文件知道 `/kv/*` 的路径与参数。这里不做缓存、不做合并、不做重试。
 *
 * 已验证的契约（来源：apps/server/routes/kv-token.js，与上游仅一行差异）：
 * - `GET  /kv/:key`            → 文档本身，无版本字段
 * - `GET  /kv/:key/metadata`   → { deviceId, key, metadata: { createdAt, updatedAt } }，不含 value
 * - `POST /kv/:key`            → { deviceId, key, created, updatedAt }（updatedAt 为 ISO 字符串）
 * - `GET  /kv/?sortBy&sortDir&limit&skip` → { items:[{key, metadata:{updatedAt}}], total_rows 为真实总数 }
 * - `GET  /check`              → { status, message, time }，无鉴权、无限流
 *
 * `_keys` 故意不使用：它的 `total_rows` 恒等于当页长度，不能作为分页终止条件。
 */

import { request } from '@/sync/httpClient'
import { getSetting } from '@/utils/settings'
import { getEffectiveServerUrl } from '@/utils/serverRotation'

function origin() {
  const url = getEffectiveServerUrl().replace(/\/+$/, '')
  if (!url) throw new Error('未配置服务器地址')
  return url
}

function headers() {
  const result = { Accept: 'application/json' }
  const kvToken = getSetting('server.kvToken')
  const siteKey = getSetting('server.siteKey')
  if (kvToken) {
    result['x-app-token'] = kvToken
  } else if (siteKey) {
    result['x-site-key'] = siteKey
  }
  return result
}

function toMillis(value) {
  if (!value) return 0
  if (typeof value === 'number') return value
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

export const kvApi = {
  /** 设备/令牌信息：`_token`。只应由 SessionService 调用，组件不要直连。 */
  async getTokenInfo() {
    const res = await request({
      url: `${origin()}/kv/_token`,
      method: 'GET',
      headers: headers(),
    })
    return res.data ?? null
  },

  /** @returns {Promise<*|null>} */
  async getDoc(key) {
    const res = await request({
      url: `${origin()}/kv/${encodeURIComponent(key)}`,
      method: 'GET',
      headers: headers(),
    })
    return res.data ?? null
  },

  /** @returns {Promise<{updatedAt:number, createdAt:number}>} */
  async getDocMeta(key) {
    const res = await request({
      url: `${origin()}/kv/${encodeURIComponent(key)}/metadata`,
      method: 'GET',
      headers: headers(),
    })
    return {
      updatedAt: toMillis(res.data?.metadata?.updatedAt),
      createdAt: toMillis(res.data?.metadata?.createdAt),
    }
  },

  /** @returns {Promise<{updatedAt:number}>} */
  async putDoc(key, value) {
    const res = await request({
      url: `${origin()}/kv/${encodeURIComponent(key)}`,
      method: 'POST',
      headers: headers(),
      data: value,
      // POST 结果未知必须由调用方处理，因此这里不重试、超时也不长于调度预算
      timeout: 15000,
      signal: undefined,
    })
    return { updatedAt: toMillis(res.data?.updatedAt) }
  },

  /**
   * 按更新时间倒序取最近变化的键（只含元数据，不含 value）。
   * @param {{limit?:number, skip?:number, sortBy?:string, sortDir?:string}} options
   */
  async listMeta(options = {}) {
    const { limit = 50, skip = 0, sortBy = 'updatedAt', sortDir = 'desc' } = options
    const params = new URLSearchParams({
      sortBy,
      sortDir,
      limit: String(limit),
      skip: String(skip),
    })
    const res = await request({
      url: `${origin()}/kv/?${params}`,
      method: 'GET',
      headers: headers(),
    })
    const items = Array.isArray(res.data?.items) ? res.data.items : []
    return {
      items: items.map((item) => ({
        key: item.key,
        updatedAt: toMillis(item.metadata?.updatedAt),
        createdAt: toMillis(item.metadata?.createdAt),
      })),
      totalRows: Number(res.data?.total_rows) || 0,
    }
  },

  /** 健康检查：无鉴权、无限流、不查库，返回服务器时钟 */
  async check(serverOrigin) {
    const base = (serverOrigin || origin()).replace(/\/+$/, '')
    const res = await request({ url: `${base}/check`, method: 'GET', timeout: 3000 })
    const time = Number(res.data?.time)
    return {
      ok: res.data?.status === 'success',
      serverTime: Number.isFinite(time) ? time : null,
    }
  },
}
