/**
 * 薄传输层。
 *
 * 与旧 `@/axios/axios.js` 的关键差别：**这里没有拦截器、没有自动重试、没有全局副作用。**
 * 一次调用 = 一次尝试；超时、取消、错误分类都在这里显式完成，重试由调度层（uploader）决定。
 * 旧实例的四层重试相乘让「一次请求最坏耗时」无法计算，那正是卡顿的来源之一。
 *
 * 用裸 axios 而不是 fetch，是为了本阶段不引入与目标无关的回归面（第三方请求仍在用 axios）。
 * 换 fetch 属于后续独立的一刀，那时只需替换本文件的 request 实现。
 */

import axios from 'axios'

const DEFAULT_TIMEOUT = 15000

const client = axios.create({
  timeout: DEFAULT_TIMEOUT,
  headers: { 'Content-Type': 'application/json' },
})

/** 限流预算：成功响应里的 RateLimit-* 头是浏览器可读的，据此主动降速 */
export const rateBudget = {
  limited: false,
  resetAt: 0,
  remaining: null,
  limit: null,
}

export class HttpError extends Error {
  constructor(kind, message, extra = {}) {
    super(message)
    this.name = 'HttpError'
    this.kind = kind
    Object.assign(this, extra)
  }
}

function readRateHeaders(headers) {
  if (!headers) return
  const limit = headers['ratelimit-limit'] ?? headers['x-ratelimit-limit']
  const remaining = headers['ratelimit-remaining'] ?? headers['x-ratelimit-remaining']
  const reset = headers['ratelimit-reset'] ?? headers['x-ratelimit-reset']
  const retryAfter = headers['retry-after']

  if (limit !== undefined) rateBudget.limit = Number(limit)
  if (remaining !== undefined) {
    const value = Number(remaining)
    rateBudget.remaining = Number.isFinite(value) ? value : null
  }
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds)) rateBudget.resetAt = Date.now() + seconds * 1000
  } else if (reset !== undefined) {
    // reset 可能是秒级时间戳或 Date 字符串
    const asNumber = Number(reset)
    const parsed = Number.isFinite(asNumber)
      ? asNumber > 1e12
        ? asNumber
        : asNumber * 1000
      : Date.parse(String(reset))
    if (Number.isFinite(parsed)) rateBudget.resetAt = parsed
  }
  rateBudget.limited = rateBudget.resetAt > Date.now()
}

function classify(error) {
  if (axios.isCancel(error) || error.code === 'ERR_CANCELED') {
    return new HttpError('aborted', '请求已取消')
  }
  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
    return new HttpError('timeout', '请求超时')
  }
  if (!error.response) {
    return new HttpError('network', error.message || '网络连接失败')
  }

  const { status, data, headers } = error.response
  const serverMessage = data && typeof data === 'object' ? data.message : undefined

  if (status === 401) return new HttpError('auth', serverMessage || '未授权', { status })
  if (status === 403) return new HttpError('forbidden', serverMessage || '无权限', { status })
  if (status === 404) return new HttpError('not_found', serverMessage || '不存在', { status })
  if (status === 429) {
    readRateHeaders(headers)
    rateBudget.limited = true
    if (!rateBudget.resetAt) rateBudget.resetAt = Date.now() + 30000
    return new HttpError('rate_limited', '请求过于频繁', { status, resetAt: rateBudget.resetAt })
  }
  if (status >= 500) return new HttpError('server', serverMessage || '服务器错误', { status })
  return new HttpError('http', serverMessage || `请求失败（${status}）`, { status })
}

/**
 * @param {{url:string, method?:string, headers?:object, data?:*, timeout?:number, signal?:AbortSignal}} config
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export async function request(config) {
  try {
    const response = await client.request({
      timeout: DEFAULT_TIMEOUT,
      ...config,
    })
    readRateHeaders(response.headers)
    return response
  } catch (error) {
    throw classify(error)
  }
}

/** 仅用于测试：清空限流预算 */
export function resetRateBudget() {
  rateBudget.limited = false
  rateBudget.resetAt = 0
  rateBudget.remaining = null
  rateBudget.limit = null
}
