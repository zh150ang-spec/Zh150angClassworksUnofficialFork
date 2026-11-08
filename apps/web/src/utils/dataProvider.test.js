/**
 * 门面层的契约测试。
 *
 * 这里守的是 L1 的三条语义：
 * 1. 本地命中不触网（这是「点开一科立刻能看」的前提）；
 * 2. 本地缺失才等远端，且失败不能被折叠成「数据不存在」；
 * 3. 保存只写本地并把上传交给 uploader，绝不在交互路径上等网络。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/utils/settings', () => ({
  getSetting: vi.fn((key) => {
    if (key === 'server.provider') return 'dual-cloud'
    return ''
  }),
  setSetting: vi.fn(),
}))

vi.mock('@/utils/serverRotation', () => ({
  getEffectiveServerUrl: () => 'https://kv.example.com',
}))

vi.mock('@/utils/networkStatus', () => ({
  networkStatus: {
    isBrowserOnline: vi.fn(() => true),
    isServerReachable: vi.fn(() => true),
    getEffectiveStatus: vi.fn(() => ({ browserOnline: true, serverReachable: true })),
  },
}))

vi.mock('@/sync/uploader', () => ({
  kick: vi.fn(),
  setReadOnly: vi.fn(),
  forceDrainNow: vi.fn(async () => {}),
  drainUntilIdle: vi.fn(async () => ({
    uploaded: 0,
    remaining: 0,
    pending: 0,
    blocked: 0,
    conflicts: 0,
    timedOut: false,
    offline: false,
  })),
}))

vi.mock('@/data/documentRepository', () => ({
  readDoc: vi.fn(),
  listLocalKeys: vi.fn(async () => []),
  commitDoc: vi.fn(async () => ({ changed: true, queued: true })),
  applyRemote: vi.fn(async () => ({ applied: true })),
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
    listMeta: vi.fn(async () => ({ items: [], totalRows: 0 })),
  },
}))

vi.mock('@/sync/syncNotifier', () => ({
  notifyConflict: vi.fn(async () => {}),
  initSyncNotifier: vi.fn(),
}))

const repo = await import('@/data/documentRepository')
const { kvApi } = await import('@/sync/kvApi')
const { networkStatus } = await import('@/utils/networkStatus')
const uploader = await import('@/sync/uploader')
const dataProvider = (await import('@/utils/dataProvider')).default

let store

beforeEach(() => {
  vi.clearAllMocks()
  store = new Map()
  repo.readDoc.mockImplementation(async (key) =>
    store.has(key) ? { key, value: store.get(key), remoteUpdatedAt: 1234, dirty: false } : null,
  )
  repo.applyRemote.mockImplementation(async (key, value, _updatedAt, exists) => {
    if (exists === false) {
      store.delete(key)
      return { applied: true }
    }
    store.set(key, value)
    return { applied: true }
  })
  networkStatus.isBrowserOnline.mockReturnValue(true)
})

describe('loadData', () => {
  it('本地命中直接返回，不触网', async () => {
    store.set('board', { homework: { 语文: { content: 'P12' } } })

    const result = await dataProvider.loadData('board')

    expect(result).toEqual({ homework: { 语文: { content: 'P12' } } })
    expect(kvApi.getDocMeta).not.toHaveBeenCalled()
    expect(kvApi.getDoc).not.toHaveBeenCalled()
  })

  it('本地缺失才走远端，并把结果写回本地', async () => {
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 123 })
    kvApi.getDoc.mockResolvedValue({ homework: {} })

    const result = await dataProvider.loadData('board')

    expect(result).toEqual({ homework: {} })
    expect(store.get('board')).toEqual({ homework: {} })
  })

  it('本地版本未知（刚从旧库导入）时后台补一次版本，不阻塞返回', async () => {
    store.set('board', { homework: {} })
    repo.readDoc.mockResolvedValue({ key: 'board', value: { homework: {} }, remoteUpdatedAt: 0 })
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 99 })
    kvApi.getDoc.mockResolvedValue({ homework: {} })

    const result = await dataProvider.loadData('board')

    expect(result).toEqual({ homework: {} })
    await vi.waitFor(() => expect(kvApi.getDocMeta).toHaveBeenCalledWith('board'))
  })

  it('远端确认不存在 → NOT_FOUND，而不是「加载失败」', async () => {
    kvApi.getDocMeta.mockRejectedValue(Object.assign(new Error('不存在'), { kind: 'not_found' }))

    const result = await dataProvider.loadData('board')

    expect(result.success).toBe(false)
    expect(result.error.code).toBe('NOT_FOUND')
  })

  it('离线且本地无数据 → NETWORK_OFFLINE', async () => {
    networkStatus.isBrowserOnline.mockReturnValue(false)

    const result = await dataProvider.loadData('board')

    expect(result.error.code).toBe('NETWORK_OFFLINE')
  })
})

describe('refreshData', () => {
  it('版本未变时只读元数据，不下载正文', async () => {
    store.set('board', { homework: {} })
    repo.readDoc.mockResolvedValue({ key: 'board', value: { homework: {} }, remoteUpdatedAt: 500 })
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 500 })

    const result = await dataProvider.refreshData('board')

    expect(result.ok).toBe(true)
    expect(kvApi.getDoc).not.toHaveBeenCalled()
  })

  it('出现冲突时返回 CONFLICT_SERVER 并保留本地值', async () => {
    repo.readDoc.mockResolvedValue({ key: 'board', value: { local: true }, remoteUpdatedAt: 1 })
    kvApi.getDocMeta.mockResolvedValue({ updatedAt: 999 })
    kvApi.getDoc.mockResolvedValue({ remote: true })
    repo.applyRemote.mockResolvedValue({ conflict: true })

    const result = await dataProvider.refreshData('board')

    expect(result.ok).toBe(false)
    expect(result.error.code).toBe('CONFLICT_SERVER')
    expect(result.value).toEqual({ local: true })
  })
})

describe('saveData', () => {
  it('只写本地并入队，立即返回，不等待网络', async () => {
    const result = await dataProvider.saveData('board', { homework: {} })

    expect(result).toEqual({ success: true, source: 'local', changed: true })
    expect(repo.commitDoc).toHaveBeenCalledWith('board', { homework: {} })
    expect(uploader.kick).toHaveBeenCalled()
    expect(kvApi.getDoc).not.toHaveBeenCalled()
    expect(kvApi.getDocMeta).not.toHaveBeenCalled()
  })

  it('内容没变时不唤醒上传', async () => {
    repo.commitDoc.mockResolvedValue({ changed: false, queued: false })

    await dataProvider.saveData('board', { homework: {} })

    expect(uploader.kick).not.toHaveBeenCalled()
  })
})

describe('syncAllToCloud 汇报真实性', () => {
  it('队列清空才返回成功', async () => {
    uploader.drainUntilIdle.mockResolvedValue({
      uploaded: 3,
      remaining: 0,
      pending: 0,
      blocked: 0,
      conflicts: 0,
      timedOut: false,
      offline: false,
    })

    const result = await dataProvider.syncAllToCloud()

    expect(result.success).toBe(true)
    expect(result.uploaded).toBe(3)
  })

  it('仍有剩余时不得报成功，并把冲突/被拒如实写进消息', async () => {
    uploader.drainUntilIdle.mockResolvedValue({
      uploaded: 1,
      remaining: 4,
      pending: 2,
      blocked: 1,
      conflicts: 1,
      timedOut: false,
      offline: false,
    })

    const result = await dataProvider.syncAllToCloud()

    expect(result.success).toBe(false)
    expect(result.error.message).toContain('冲突')
    expect(result.error.message).toContain('被云端拒绝')
    expect(result.error.message).toContain('仍在队列')
  })

  it('离线时明确说明未上传，而不是假装完成', async () => {
    uploader.drainUntilIdle.mockResolvedValue({
      uploaded: 0,
      remaining: 2,
      pending: 2,
      blocked: 0,
      conflicts: 0,
      timedOut: false,
      offline: true,
    })

    const result = await dataProvider.syncAllToCloud()

    expect(result.success).toBe(false)
    expect(result.error.message).toContain('离线')
  })
})
