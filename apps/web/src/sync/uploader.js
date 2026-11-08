/**
 * 待发件箱执行器：**唯一**向云端写业务文档的地方。
 *
 * 三条硬规则：
 * 1. 同 key 串行、全局并发 1。后端是整键覆盖且没有 CAS，并发写只会互相覆盖。
 * 2. 传输层不重试。POST 超时意味着「结果未知」，盲目重发可能盖掉第三方的写；
 *    下一轮先读远端版本与值，再决定 ACK / 重写 / 冲突。
 * 3. 冲突不自动合并、不静默覆盖：保留本地、记录远端、交给用户决定。
 *
 * 调度由事件驱动（本地提交、联网、页面可见、限流恢复），没有固定轮询。
 */

import * as repo from '@/data/documentRepository'
import { kvApi } from '@/sync/kvApi'
import { rateBudget } from '@/sync/httpClient'
import { getSetting } from '@/utils/settings'

const BACKOFF_MS = [2000, 5000, 15000, 30000, 60000, 300000]
const MAX_PER_WAKE = 5
const KICK_DELAY_MS = 300
const LOCK_NAME = 'classworks-outbox'

let started = false
let readOnly = false
let draining = false
let timer = null
let lastUploadAt = null
let uploadedCount = 0
const listeners = new Set()

function emit(event) {
  listeners.forEach((listener) => {
    try {
      listener(event)
    } catch (error) {
      console.warn('同步事件监听器出错:', error)
    }
  })
}

/** 订阅上传事件：uploaded / conflict / blocked */
export function onSyncEvent(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setReadOnly(flag) {
  readOnly = !!flag
}

function isEnabled() {
  // 纯本地模式没有任何云端写入
  return getSetting('server.provider') !== 'kv-local'
}

function backoffFor(attempts) {
  const base = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)]
  // full jitter：避免多台设备在服务恢复瞬间同时重试
  return Math.round(base * (0.4 + Math.random() * 0.6))
}

function scheduleAt(timestamp) {
  if (timer || !started) return
  const delay = Math.max(500, timestamp - Date.now())
  timer = setTimeout(() => {
    timer = null
    drain()
  }, delay)
}

function clearTimer() {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}

/** 有本地提交时调用：合并短时间内的连续编辑，避免每次按键都唤醒一轮上传 */
export function kick(delay = KICK_DELAY_MS) {
  if (!started || readOnly || !isEnabled()) return
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    drain()
  }, delay)
}

async function withLock(fn) {
  if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) {
    try {
      return await navigator.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
        if (!lock) return false
        return fn()
      })
    } catch {
      return fn()
    }
  }
  return fn()
}

export async function drain() {
  return drainInternal(false)
}

/**
 * @param {boolean} force 手动「立即同步」时忽略 started（服务被停掉也应能手动推一次）
 * @returns {Promise<number>} 本次实际处理的条数（0 表示没有可推进的工作）
 */
async function drainInternal(force = false) {
  if ((!started && !force) || draining || readOnly || !isEnabled()) return 0
  draining = true
  try {
    const processed = await withLock(async () => {
      let count = 0
      for (let i = 0; i < MAX_PER_WAKE; i++) {
        if ((!started && !force) || readOnly) return count
        if (rateBudget.limited && rateBudget.resetAt > Date.now()) {
          scheduleAt(rateBudget.resetAt + 1000)
          return count
        }
        const [item] = await repo.listDueOutbox(Date.now(), 1)
        if (!item) break
        await uploadOne(item)
        count++
      }

      const [next] = await repo.listDueOutbox(Date.now(), 1)
      if (next) scheduleAt(next.nextAttemptAt || Date.now() + 1000)
      return count
    })

    // withLock 拿不到锁时返回 false（另一个标签页在跑），视为没有推进
    return typeof processed === 'number' ? processed : 0
  } finally {
    draining = false
  }
}

async function post(item) {
  try {
    const { updatedAt } = await kvApi.putDoc(item.key, item.desired)
    await repo.markSynced(item.key, updatedAt || Date.now(), { seq: item.seq, value: item.desired })
    uploadedCount++
    lastUploadAt = Date.now()
    emit({ type: 'uploaded', key: item.key })
  } catch (error) {
    if (error.kind === 'timeout' || error.kind === 'network' || error.kind === 'aborted') {
      // 结果未知：保持 pending，下一轮先核对远端再决定，绝不盲目重发
      await repo.patchOutbox(item.key, {
        state: 'pending',
        nextAttemptAt: Date.now() + 1500,
        lastError: 'unknown-result',
      })
      return
    }
    await handleError(item, error)
  }
}

async function handleError(item, error) {
  const kind = error?.kind || 'network'

  if (kind === 'auth' || kind === 'forbidden') {
    await repo.patchOutbox(item.key, { state: 'paused-auth', lastError: kind })
    emit({ type: 'blocked', key: item.key, reason: kind })
    return
  }

  if (kind === 'rate_limited') {
    const retryAt = (error.resetAt || Date.now() + 30000) + 1000
    await repo.patchOutbox(item.key, {
      state: 'pending',
      nextAttemptAt: retryAt,
      lastError: kind,
    })
    scheduleAt(retryAt)
    return
  }

  if (kind === 'http') {
    // 确定性拒绝（400/413/422）：重试不会变好，保留本地并让诊断页可见
    await repo.patchOutbox(item.key, { state: 'blocked', lastError: error.message })
    emit({ type: 'blocked', key: item.key, reason: 'http' })
    return
  }

  const attempts = (item.attempts || 0) + 1
  await repo.patchOutbox(item.key, {
    state: 'pending',
    attempts,
    nextAttemptAt: Date.now() + backoffFor(attempts),
    lastError: error.message || kind,
  })
}

async function uploadOne(item) {
  await repo.patchOutbox(item.key, { state: 'uploading' })

  try {
    // 用户在「从本地迁移」里显式选择了覆盖云端：不再做 base 比对，
    // 否则这个动作会被自己的冲突检查挡住，永远迁不上去。
    if (item.force) {
      return await post(item)
    }

    let remoteUpdatedAt = 0
    let exists = true
    try {
      const meta = await kvApi.getDocMeta(item.key)
      remoteUpdatedAt = meta.updatedAt
    } catch (error) {
      if (error.kind !== 'not_found') throw error
      exists = false
    }

    if (!exists) {
      if (item.base === null || item.base === undefined) {
        // 云端从来没有过这个键 → 正常创建
        return await post(item)
      }
      // 云端被删了，本地还有未上传改动 → 交给用户
      return await conflict(item, null, 0, false)
    }

    // 快路径：远端版本时间没变，说明没人写过，不必再拉 value
    if (item.baseUpdatedAt && remoteUpdatedAt === item.baseUpdatedAt) {
      return await post(item)
    }

    const remoteValue = await kvApi.getDoc(item.key)
    const outcome = await repo.applyRemote(item.key, remoteValue, remoteUpdatedAt, true, item.seq)

    if (outcome.ack) {
      uploadedCount++
      lastUploadAt = Date.now()
      emit({ type: 'uploaded', key: item.key, acknowledged: true })
      return
    }
    if (outcome.conflict) {
      emit({ type: 'conflict', key: item.key })
      return
    }
    return await post(item)
  } catch (error) {
    await handleError(item, error)
  }
}

async function conflict(item, remoteValue, remoteUpdatedAt, remoteExists) {
  const outcome = await repo.applyRemote(item.key, remoteValue, remoteUpdatedAt, remoteExists)
  if (outcome.conflict || !remoteExists) {
    emit({ type: 'conflict', key: item.key })
  }
}

export function start() {
  if (started) return
  if (!isEnabled()) return
  started = true
  kick(0)
}

export function stop() {
  started = false
  clearTimer()
}

export function restart() {
  stop()
  start()
}

export function isActive() {
  return started
}

export function forceDrainNow() {
  clearTimer()
  return drainInternal(true)
}

/**
 * 跑到「队列里没有到期项」为止，并如实汇报结果。
 *
 * 这是给「立即同步」按钮用的：旧实现点一下就直接弹「同步完成」，与真实状态无关。
 * 现在返回值里的每一个数字都来自实际事件与队列快照，没上传完就返回 success=false。
 *
 * @param {{timeoutMs?:number}} [options]
 * @returns {Promise<{uploaded:number, remaining:number, pending:number, blocked:number,
 *   conflicts:number, timedOut:boolean, offline:boolean}>}
 */
export async function drainUntilIdle({ timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let uploaded = 0
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false

  const off = onSyncEvent((event) => {
    if (event.type === 'uploaded') uploaded++
  })

  try {
    while (!offline && Date.now() < deadline) {
      // 由 drainInternal 自己决定取哪一条；这里只看「这一轮有没有推进」。
      // 不做「先偷看一条再交给 drain」——那会让两次读取之间的状态变化变成丢更新。
      const processed = await drainInternal(true)
      if (!processed) break
    }
  } finally {
    off()
  }

  const summary = await repo.getSyncSummary()
  return {
    uploaded,
    remaining: summary.total,
    pending: summary.pending,
    blocked: summary.blocked,
    conflicts: summary.conflicts,
    timedOut: Date.now() >= deadline && summary.total > 0,
    offline,
  }
}

export function getLastUploadAt() {
  return lastUploadAt
}

export function getUploadedCount() {
  return uploadedCount
}

export async function getStatus() {
  const summary = await repo.getSyncSummary()
  return {
    isRunning: started,
    isEnabled: isEnabled(),
    isReadOnly: readOnly,
    isSyncing: draining,
    pending: summary.pending,
    blocked: summary.blocked,
    conflicts: summary.conflicts,
    total: summary.total,
    lastUploadAt,
    uploadedCount,
    rateLimited: rateBudget.limited,
    rateResetAt: rateBudget.resetAt,
  }
}
