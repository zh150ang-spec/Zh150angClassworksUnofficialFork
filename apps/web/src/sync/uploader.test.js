/**
 * 上传执行器的状态机测试。
 *
 * 重点不是「成功路径能跑」，而是三条最容易写错、且一错就会丢数据的规则：
 * 1. POST 结果未知时绝不盲目重发（否则可能盖掉第三方的写）；
 * 2. 远端已有相同内容时不再 POST（只算 ACK）；
 * 3. 远端被改过时进入冲突，不自动覆盖。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/utils/settings', () => ({
  getSetting: vi.fn((key) => (key === 'server.provider' ? 'dual-cloud' : undefined)),
}))

vi.mock('@/sync/httpClient', () => ({
  rateBudget: { limited: false, resetAt: 0, remaining: null, limit: null },
}))

vi.mock('@/data/documentRepository', () => ({
  listDueOutbox: vi.fn(),
  patchOutbox: vi.fn(),
  markSynced: vi.fn(),
  applyRemote: vi.fn(),
  getSyncSummary: vi.fn(async () => ({
    pending: 0,
    uploading: 0,
    blocked: 0,
    conflicts: 0,
    total: 0,
  })),
}))

vi.mock('@/sync/kvApi', () => ({
  kvApi: {
    getDocMeta: vi.fn(),
    getDoc: vi.fn(),
    putDoc: vi.fn(),
  },
}))

const repo = await import('@/data/documentRepository')
const { kvApi } = await import('@/sync/kvApi')
const uploader = await import('@/sync/uploader')

const ITEM = {
  key: 'classworks-data-20260101',
  desired: { homework: { 语文: { content: 'P12' } } },
  base: { homework: {} },
  baseUpdatedAt: 1000,
  seq: 1,
  attempts: 0,
}

/** 让 drain 只跑一轮：第一次返回一条待上传项，之后返回空 */
function queueOnce(item = ITEM) {
  let served = false
  repo.listDueOutbox.mockImplementation(async () => {
    if (served) return []
    served = true
    return [item]
  })
}

function resetMocks() {
  vi.clearAllMocks()
  repo.patchOutbox.mockResolvedValue(null)
  repo.listDueOutbox.mockResolvedValue([])
  uploader.stop()
}

describe('uploader.uploadOne 决策', () => {
  beforeEach(resetMocks)

  it('远端版本未变 → 直接 POST，并按响应写入权威版本时间', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 1000 })
    kvApi.putDoc.mockResolvedValue({ updatedAt: 2000 })

    await uploader.forceDrainNow()

    expect(kvApi.getDoc).not.toHaveBeenCalled()
    expect(kvApi.putDoc).toHaveBeenCalledTimes(1)
    expect(repo.markSynced).toHaveBeenCalledWith(ITEM.key, 2000, {
      seq: 1,
      value: ITEM.desired,
    })
  })

  it('远端已有相同内容 → 只 ACK，不再 POST', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 2000 })
    kvApi.getDoc.mockResolvedValue(ITEM.desired)
    repo.applyRemote.mockResolvedValue({ ack: true })

    await uploader.forceDrainNow()

    expect(kvApi.putDoc).not.toHaveBeenCalled()
    expect(repo.markSynced).not.toHaveBeenCalled()
  })

  it('远端被第三方改过 → 进入冲突，不覆盖', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 2000 })
    kvApi.getDoc.mockResolvedValue({ homework: { 语文: { content: '别人的内容' } } })
    repo.applyRemote.mockResolvedValue({ conflict: true })

    const events = []
    const off = uploader.onSyncEvent((event) => events.push(event))
    await uploader.forceDrainNow()
    off()

    expect(kvApi.putDoc).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === 'conflict')).toBe(true)
  })

  it('POST 超时 → 结果未知，不重发，只排一次延迟核对', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 1000 })
    const timeout = Object.assign(new Error('请求超时'), { kind: 'timeout' })
    kvApi.putDoc.mockRejectedValue(timeout)

    await uploader.forceDrainNow()

    expect(kvApi.putDoc).toHaveBeenCalledTimes(1)
    const patch = repo.patchOutbox.mock.calls.at(-1)[1]
    expect(patch.state).toBe('pending')
    expect(patch.lastError).toBe('unknown-result')
    expect(repo.markSynced).not.toHaveBeenCalled()
  })

  it('429 → 按 reset 暂停，而不是反复重试', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 1000 })
    const resetAt = Date.now() + 42000
    const limited = Object.assign(new Error('请求过于频繁'), { kind: 'rate_limited', resetAt })
    kvApi.putDoc.mockRejectedValue(limited)

    await uploader.forceDrainNow()

    const patch = repo.patchOutbox.mock.calls.at(-1)[1]
    expect(patch.state).toBe('pending')
    expect(patch.nextAttemptAt).toBeGreaterThanOrEqual(resetAt)
  })

  it('401 → 暂停上传等待修复，不重试', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 1000 })
    kvApi.putDoc.mockRejectedValue(Object.assign(new Error('未授权'), { kind: 'auth' }))

    await uploader.forceDrainNow()

    const patch = repo.patchOutbox.mock.calls.at(-1)[1]
    expect(patch.state).toBe('paused-auth')
  })

  it('云端整键被删但本地有改动 → 冲突，不盲目重建', async () => {
    queueOnce()
    kvApi.getDocMeta.mockRejectedValue(Object.assign(new Error('不存在'), { kind: 'not_found' }))
    repo.applyRemote.mockResolvedValue({ conflict: true })

    await uploader.forceDrainNow()

    expect(kvApi.putDoc).not.toHaveBeenCalled()
  })

  it('首次创建（无 base、云端也没有）→ 正常 POST', async () => {
    queueOnce({ ...ITEM, base: null, baseUpdatedAt: null })
    kvApi.getDocMeta.mockRejectedValue(Object.assign(new Error('不存在'), { kind: 'not_found' }))
    kvApi.putDoc.mockResolvedValue({ updatedAt: 3000 })

    await uploader.forceDrainNow()

    expect(kvApi.putDoc).toHaveBeenCalledTimes(1)
    expect(repo.markSynced).toHaveBeenCalledWith(ITEM.key, 3000, {
      seq: 1,
      value: ITEM.desired,
    })
  })
})

describe('drainUntilIdle 汇报真实性', () => {
  beforeEach(resetMocks)

  it('队列清空时 remaining=0 且如实计数上传条数', async () => {
    queueOnce()
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 1000 })
    kvApi.putDoc.mockResolvedValue({ updatedAt: 2000 })
    repo.getSyncSummary.mockResolvedValue({
      pending: 0,
      uploading: 0,
      blocked: 0,
      conflicts: 0,
      total: 0,
    })

    const result = await uploader.drainUntilIdle({ timeoutMs: 1000 })

    expect(result).toMatchObject({ uploaded: 1, remaining: 0, offline: false })
  })

  it('离线（navigator.onLine=false）时不上传，也不谎报成功', async () => {
    queueOnce()
    repo.getSyncSummary.mockResolvedValue({
      pending: 1,
      uploading: 0,
      blocked: 0,
      conflicts: 0,
      total: 1,
    })
    vi.stubGlobal('navigator', { onLine: false })

    const result = await uploader.drainUntilIdle({ timeoutMs: 1000 })
    vi.unstubAllGlobals()

    expect(kvApi.putDoc).not.toHaveBeenCalled()
    expect(result.offline).toBe(true)
    expect(result.remaining).toBe(1)
    expect(result.uploaded).toBe(0)
  })
})
