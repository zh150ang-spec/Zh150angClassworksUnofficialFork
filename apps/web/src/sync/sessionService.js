/**
 * 会话信息单飞 + 缓存。
 *
 * 背景：`_token` 在首屏被四处各自拉一次（token 展示、学生名册、只读警告、作业网格），
 * 每次都是独立请求，而且都绕过了数据层。这里把它们收成一个入口：
 * 同 token 的并发调用共享同一个 promise，成功结果缓存 10 分钟，token 变了立即失效。
 *
 * 只做「取回来并缓存」，不做重试、不做鉴权判断。
 */

import { getSetting } from '@/utils/settings'
import { kvApi } from '@/sync/kvApi'

const TTL_MS = 10 * 60 * 1000

let cache = null
let cachedAt = 0
let cachedToken = null
let inflight = null

export async function getTokenInfo(options = {}) {
  const token = getSetting('server.kvToken')
  if (!token) return null

  const fresh = !options.force && cache && cachedToken === token && Date.now() - cachedAt < TTL_MS
  if (fresh) return cache
  if (inflight) return inflight

  inflight = (async () => {
    const data = await kvApi.getTokenInfo()
    cache = data
    cachedAt = Date.now()
    cachedToken = token
    return data
  })()

  try {
    return await inflight
  } finally {
    inflight = null
  }
}

export function invalidateSession() {
  cache = null
  cachedAt = 0
  cachedToken = null
  inflight = null
}
