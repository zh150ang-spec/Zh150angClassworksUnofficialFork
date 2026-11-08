/**
 * 后台同步控制器（L1）。
 *
 * 旧实现是「三阶段扫描 + 离线队列 + 随机 600~1200 秒定时器 + 即时退避」，
 * 它和 socket、自动刷新、页面下载各自维护一套触发源，是重复请求与状态错乱的主要来源。
 *
 * 现在它只是 uploader 的薄壳：保留同名方法，让设置页、main.js、useTokenDisplay
 * 这些调用方不需要改动。真正的调度、退避、锁都在 `@/sync/uploader` 里。
 */

import { getSetting } from '@/utils/settings'
import { networkStatus } from '@/utils/networkStatus'
import * as uploader from '@/sync/uploader'

let lastSyncTime = null
let unsubscribeNetwork = null

function isEnabled() {
  return getSetting('sync.enabled') !== false
}

function isCloudMode() {
  const provider = getSetting('server.provider')
  return provider !== 'kv-local'
}

const BackgroundSyncService = {
  start() {
    if (!isEnabled() || !isCloudMode()) return
    uploader.start()

    if (!unsubscribeNetwork) {
      unsubscribeNetwork = networkStatus.subscribe((event) => {
        if (event.type === 'online' && event.wasOffline) {
          uploader.kick(0)
        }
      })
    }
  },

  stop() {
    uploader.stop()
    if (unsubscribeNetwork) {
      unsubscribeNetwork()
      unsubscribeNetwork = null
    }
  },

  restart() {
    this.stop()
    this.start()
  },

  isActive() {
    return uploader.isActive()
  },

  setReadOnlyState(isReadOnly) {
    uploader.setReadOnly(isReadOnly)
  },

  /** 本地提交后立刻唤醒（保留旧名，调用方无需改动） */
  scheduleImmediate() {
    uploader.kick(0)
  },

  forceSyncNow() {
    return uploader.forceDrainNow()
  },

  getStatus() {
    const net = networkStatus.getEffectiveStatus()
    return {
      isRunning: uploader.isActive(),
      isEnabled: isEnabled(),
      isDualMode: isCloudMode(),
      lastSyncTime,
      syncedCount: uploader.getUploadedCount(),
      queueLength: 0,
      minInterval: 0,
      maxInterval: 0,
      isReadOnly: false,
      isSyncing: false,
      immediateAttempts: 0,
      browserOnline: net.browserOnline,
      serverReachable: net.serverReachable,
    }
  },

  getLastSyncTime() {
    return lastSyncTime
  },

  getSyncedCount() {
    return uploader.getUploadedCount()
  },
}

// 上传成功后记录一次「上次同步」时间，供设置页展示
uploader.onSyncEvent((event) => {
  if (event.type === 'uploaded') lastSyncTime = Date.now()
})

export default BackgroundSyncService
