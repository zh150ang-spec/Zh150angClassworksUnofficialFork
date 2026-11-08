/**
 * 同步内核的本地库。
 *
 * 为什么是**新库**而不是升级旧库 `ClassworksDB`：
 * 旧版本打开 IndexedDB 时指定的是 version 5；如果新版本把同一个库升到 6，回滚到旧版本时
 * `openDB` 会直接抛 VersionError，整个应用打不开，连本地缓存都读不到。新库让旧版继续
 * 打开旧库（回滚基座），新库对旧版来说只是不存在。
 *
 * 旧库只在首次启动时被**只读**导入一次，之后不再读写。
 */

import { openDB } from 'idb'
import { getSetting } from '@/utils/settings'

export const SYNC_DB_NAME = 'ClassworksSyncDB'
const SYNC_DB_VERSION = 1
const LEGACY_DB_NAME = 'ClassworksDB'
const LEGACY_MIGRATION_FLAG = 'legacyMigration'

let dbPromise = null

/** 分区标识：同一台设备（同一 namespace）共享一份本地数据 */
export function getPartition() {
  return getSetting('device.uuid') || 'default'
}

/** 文档与待发件箱都用 `${partition}:${key}` 作为主键，天然按分区隔离 */
export function recordId(partition, key) {
  return `${partition}:${key}`
}

function createDb() {
  return openDB(SYNC_DB_NAME, SYNC_DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('documents')) {
        const store = db.createObjectStore('documents', { keyPath: 'id' })
        store.createIndex('by-partition', 'partition')
      }
      if (!db.objectStoreNames.contains('outbox')) {
        const store = db.createObjectStore('outbox', { keyPath: 'id' })
        store.createIndex('by-partition', 'partition')
        store.createIndex('by-state', 'state')
        store.createIndex('by-next-attempt', 'nextAttemptAt')
      }
      if (!db.objectStoreNames.contains('conflicts')) {
        const store = db.createObjectStore('conflicts', { keyPath: 'id' })
        store.createIndex('by-created-at', 'createdAt')
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'k' })
      }
    },
  })
}

export async function getDb() {
  if (!dbPromise) dbPromise = createDb()
  return dbPromise
}

// 旧库导入只做一次；读路径 await 这个 promise，避免「首批读取跑在导入之前」而读到空库。
let migrationPromise = null

export function ensureMigrated() {
  if (!migrationPromise) {
    migrationPromise = migrateLegacyOnce().catch((error) => {
      console.warn('旧库导入异常，将从云端重新拉取:', error)
      return { migrated: 0, skipped: false }
    })
  }
  return migrationPromise
}

async function legacyDbExists() {
  try {
    if (typeof indexedDB.databases === 'function') {
      const list = await indexedDB.databases()
      return list.some((entry) => entry.name === LEGACY_DB_NAME)
    }
  } catch {
    // 某些浏览器不支持 databases()，退化为直接尝试打开
  }
  return null
}

/**
 * 把旧库 `kv` store 的文档只读导入新库。
 *
 * 幂等：完成后写 `meta.legacyMigration`，重复启动直接跳过。旧库不做任何修改，
 * 也不删除——回滚时旧版仍能读到自己那份数据。
 *
 * 导入的文档 `remoteUpdatedAt = 0`（未知），因此第一次 refresh 一定会去问一次元数据，
 * 不会把陈旧本地值当成「与云端一致」。
 *
 * @returns {Promise<{migrated:number, skipped:boolean}>}
 */
export async function migrateLegacyOnce() {
  const db = await getDb()
  const flag = await db.get('meta', LEGACY_MIGRATION_FLAG)
  if (flag) return { migrated: 0, skipped: true }

  const exists = await legacyDbExists()
  if (exists === false) {
    await db.put('meta', { k: LEGACY_MIGRATION_FLAG, v: 1 })
    return { migrated: 0, skipped: true }
  }

  let migrated = 0
  let legacy = null
  try {
    legacy = await openDB(LEGACY_DB_NAME)
    if (!legacy.objectStoreNames.contains('kv')) {
      await db.put('meta', { k: LEGACY_MIGRATION_FLAG, v: 1 })
      return { migrated: 0, skipped: true }
    }

    const partition = getPartition()
    const keys = await legacy.getAllKeys('kv')
    const values = await legacy.getAll('kv')

    // 分批提交：一次几百个键，避免单个事务过大被中止
    const BATCH = 200
    for (let start = 0; start < keys.length; start += BATCH) {
      const tx = db.transaction('documents', 'readwrite')
      const store = tx.store
      for (let i = start; i < Math.min(start + BATCH, keys.length); i++) {
        const key = keys[i]
        let value = values[i]
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value)
          } catch {
            continue
          }
        }
        if (value === undefined) continue
        await store.put({
          id: recordId(partition, key),
          partition,
          key,
          value,
          // 0 表示「本地有值但不知道云端版本」，refresh 时会补上
          remoteUpdatedAt: 0,
          dirty: false,
          localSeq: 0,
          updatedAt: Date.now(),
        })
        migrated++
      }
      await tx.done
    }
  } catch (error) {
    // 导入失败不阻塞启动：新库为空时读路径会走远端，行为等价于首次安装
    console.warn('旧库导入失败，将从云端重新拉取:', error)
  } finally {
    if (legacy) {
      try {
        legacy.close()
      } catch {
        /* ignore */
      }
    }
  }

  await db.put('meta', { k: LEGACY_MIGRATION_FLAG, v: 1 })
  return { migrated, skipped: false }
}
