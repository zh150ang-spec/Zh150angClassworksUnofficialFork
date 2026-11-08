/**
 * 后台同步控制器只是 uploader 的薄壳：这里守的是「对外形状不变」，
 * 让设置页、main.js、useTokenDisplay 的调用不需要跟着改。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/utils/settings', () => ({
  getSetting: vi.fn((key) => {
    if (key === 'server.provider') return 'dual-cloud'
    if (key === 'sync.enabled') return true
    return undefined
  }),
}))

vi.mock('@/utils/networkStatus', () => ({
  networkStatus: {
    subscribe: vi.fn(() => () => {}),
    getEffectiveStatus: vi.fn(() => ({ browserOnline: true, serverReachable: true })),
  },
}))

vi.mock('@/sync/uploader', () => ({
  start: vi.fn(),
  stop: vi.fn(),
  kick: vi.fn(),
  forceDrainNow: vi.fn(async () => {}),
  isActive: vi.fn(() => true),
  setReadOnly: vi.fn(),
  getUploadedCount: vi.fn(() => 7),
  onSyncEvent: vi.fn(),
}))

const uploader = await import('@/sync/uploader')
const backgroundSync = (await import('@/utils/backgroundSync')).default

beforeEach(() => {
  vi.clearAllMocks()
})

describe('backgroundSync 控制面', () => {
  it('start 委托给 uploader', () => {
    backgroundSync.start()
    expect(uploader.start).toHaveBeenCalled()
  })

  it('stop 停止 uploader', () => {
    backgroundSync.start()
    backgroundSync.stop()
    expect(uploader.stop).toHaveBeenCalled()
  })

  it('scheduleImmediate 立即唤醒（保留旧名）', () => {
    backgroundSync.scheduleImmediate()
    expect(uploader.kick).toHaveBeenCalledWith(0)
  })

  it('getStatus 仍提供设置页读取的字段', () => {
    const status = backgroundSync.getStatus()
    expect(status).toMatchObject({
      isRunning: true,
      browserOnline: true,
      serverReachable: true,
      syncedCount: 7,
    })
  })
})
