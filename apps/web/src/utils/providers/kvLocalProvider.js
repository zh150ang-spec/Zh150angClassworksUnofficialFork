/**
 * 旧本地 provider 的**适配层**（L1 过渡）。
 *
 * L1 之后，业务数据的真实存储在 `ClassworksSyncDB`（见 `@/data/syncDb` 与
 * `@/data/documentRepository`）。但设置页、离线指示器、数据库管理页、首页重置流程
 * 仍在调用本模块的方法。与其同时改四个组件（每个都有自己的加载/错误处理），
 * 不如把本模块改成新仓库之上的薄适配器：调用方零改动，读写落到同一份数据。
 *
 * 旧库 `ClassworksDB` 从 L1 起只被 `syncDb.migrateLegacyOnce()` 只读导入一次，
 * 不再由任何业务路径写入。这个文件不会再打开它。
 */

import { getDb, getPartition, recordId } from '@/data/syncDb'
import * as repo from '@/data/documentRepository'
import { formatResponse, formatError } from '@/utils/dataProvider'

function ok(data) {
  return formatResponse(data)
}

export const kvLocalProvider = {
  async loadData(key) {
    try {
      const doc = await repo.readDoc(key)
      if (!doc) return formatError('数据不存在', 'NOT_FOUND')
      return ok(doc.value)
    } catch (error) {
      return formatError('本地数据加载失败: ' + error.message, 'LOCAL_LOAD_ERROR')
    }
  },

  async saveData(key, data) {
    try {
      await repo.commitDoc(key, data)
      return ok(true)
    } catch (error) {
      return formatError('本地保存失败: ' + error.message, 'LOCAL_SAVE_ERROR')
    }
  },

  async removeKey(key) {
    const db = await getDb()
    const id = recordId(getPartition(), key)
    await db.delete('documents', id)
    await db.delete('outbox', id)
    await db.delete('conflicts', id)
    return ok(true)
  },

  async loadKeys() {
    const keys = await repo.listLocalKeys()
    return { ...ok(true), keys, total_rows: keys.length }
  },

  async countKeys() {
    return (await repo.listLocalKeys()).length
  },

  async clearAll() {
    const db = await getDb()
    // 只清业务数据，不动 meta（否则旧库导入标记会丢，下次启动会重新导入）
    await db.clear('documents')
    await db.clear('outbox')
    await db.clear('conflicts')
    return ok(true)
  },

  async getStorageInfo() {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
      try {
        const { usage = 0, quota = 0 } = await navigator.storage.estimate()
        return { usage, quota, usagePercent: quota ? (usage / quota) * 100 : 0 }
      } catch {
        /* 忽略：存储估算不可用不影响主流程 */
      }
    }
    return { usage: 0, quota: 0, usagePercent: 0 }
  },

  // ——— 待上传队列（旧名保留，供离线指示器与设置页使用） ———

  async getOfflineQueue() {
    const db = await getDb()
    const partition = getPartition()
    const items = await db.getAllFromIndex('outbox', 'by-partition', partition)
    // 只把「等待上传」算进队列；冲突与被云端拒绝的项单独计数，
    // 否则队列会永远显示还差几项，看起来像同步卡住了。
    const waiting = items.filter((item) => item.state === 'pending' || item.state === 'uploading')
    return {
      success: true,
      data: waiting.map((item) => ({ id: item.id, key: item.key, addedAt: item.createdAt })),
    }
  },

  async getOfflineQueueCount() {
    const queue = await this.getOfflineQueue()
    return queue.data.length
  },

  async addToOfflineQueue() {
    // 新模型下保存即入队，无需外部追加
    return ok(true)
  },

  async removeFromOfflineQueue(id) {
    const db = await getDb()
    await db.delete('outbox', id)
    return ok(true)
  },

  async removeKeyFromOfflineQueue(key) {
    const db = await getDb()
    await db.delete('outbox', recordId(getPartition(), key))
    return ok(true)
  },
}

export default kvLocalProvider
