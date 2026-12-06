/**
 * 数据层门面（L1）。
 *
 * 语义（与旧实现的关键差别）：
 * - **云端是共识，本地是缓存 + 待发件箱。** 读优先读本地，本地没有才等远端；
 *   写只落本地并排队，不等网络。
 * - 写路径不再有合并：`saveData(key, 文档)` 就是整份覆盖本地缓存，云端上传由 uploader
 *   用 base/remote/desired 三方比较决定「直接写 / 确认已落地 / 冲突」。
 * - 这里不再有 provider 分支工厂、离线队列、内存暂存、多层重试。网络状态只影响
 *   「要不要尝试远端」，不影响数据语义。
 *
 * 保留同名同返回值的公开方法，是为了让 `index.vue` 等调用方零改动；后续再逐组件收口。
 */

import { getSetting, setSetting } from '@/utils/settings'
import { getEffectiveServerUrl } from '@/utils/serverRotation'
import { networkStatus } from '@/utils/networkStatus'
import { kvApi } from '@/sync/kvApi'
import * as uploader from '@/sync/uploader'
import * as repo from '@/data/documentRepository'
import { listLocalKeys, readDoc } from '@/data/documentRepository'
import { openConflict } from '@/sync/conflictStore'

export const formatResponse = (data) => data

const RETRYABLE_ERROR_CODES = new Set([
  'NETWORK_ERROR',
  'SERVER_LOAD_ERROR',
  'SERVER_READ_FAILED',
  'DATA_UNAVAILABLE',
  'LOAD_ERROR',
])

export const formatError = (message, code = 'UNKNOWN_ERROR', options = {}) => {
  const { retryable, ...extra } = options
  return {
    success: false,
    error: {
      code,
      message,
      retryable: retryable ?? RETRYABLE_ERROR_CODES.has(code),
      ...extra,
    },
  }
}

let _isReadOnly = false

function isLocalOnly() {
  return getSetting('server.provider') === 'kv-local'
}

function mapHttpError(error) {
  if (error?.kind === 'auth') {
    return formatError(error.message || '认证失败', 'UNAUTHORIZED')
  }
  if (error?.kind === 'forbidden') {
    return formatError(error.message || '无权限访问', 'PERMISSION_DENIED')
  }
  if (error?.kind === 'rate_limited') {
    return formatError('请求过于频繁，稍后自动重试', 'RATE_LIMITED', { retryable: true })
  }
  if (error?.kind === 'server') {
    return formatError(error.message || '服务器错误', 'SERVER_LOAD_ERROR')
  }
  return formatError(error?.message || '网络连接失败', 'NETWORK_ERROR')
}

/**
 * 从远端刷新单个 key（先取元数据，只有版本变了才取正文）。
 *
 * 「谁改了」只比较服务端返回的 updatedAt，绝不拿本地时钟去比——本地时钟可能比服务端快十几秒。
 *
 * @param {string} key
 * @returns {Promise<{ok:boolean, value?:*, changed?:boolean, conflict?:boolean, code?:string, message?:string}>}
 */
async function refreshDoc(key) {
  if (isLocalOnly()) {
    const doc = await readDoc(key)
    return doc ? { ok: true, value: doc.value } : { ok: false, code: 'NOT_FOUND' }
  }

  if (!networkStatus.isBrowserOnline()) {
    const doc = await readDoc(key)
    if (doc) return { ok: true, value: doc.value, offline: true }
    return { ok: false, code: 'NETWORK_OFFLINE', message: '网络不可用' }
  }

  let meta
  try {
    meta = await kvApi.getDocMeta(key)
  } catch (error) {
    if (error.kind === 'not_found') {
      await repo.applyRemote(key, null, 0, false)
      return { ok: false, code: 'NOT_FOUND', message: '数据不存在' }
    }
    const doc = await readDoc(key).catch(() => null)
    if (doc) return { ok: true, value: doc.value, stale: true, error: mapHttpError(error) }
    return { ...mapHttpError(error), ok: false }
  }

  try {
    const doc = await readDoc(key)
    if (doc && meta.updatedAt && meta.updatedAt === doc.remoteUpdatedAt) {
      // 版本没变：一个元数据请求就够了，不下载正文
      return { ok: true, value: doc.value, unchanged: true }
    }

    const value = await kvApi.getDoc(key)
    const outcome = await repo.applyRemote(key, value, meta.updatedAt, true)
    const current = await readDoc(key)

    if (outcome.conflict) {
      openConflict(key).catch(() => {})
      return {
        ...formatError('云端与本地都有改动，需要你确认保留哪一份', 'CONFLICT_SERVER'),
        ok: false,
        conflict: true,
        value: current?.value ?? value,
      }
    }

    return { ok: true, value: current?.value ?? value, changed: Boolean(outcome.applied) }
  } catch (error) {
    const doc = await readDoc(key).catch(() => null)
    if (doc) return { ok: true, value: doc.value, stale: true, error: mapHttpError(error) }
    return { ...mapHttpError(error), ok: false }
  }
}

const dataProvider = {
  setReadOnlyState(isReadOnly) {
    _isReadOnly = !!isReadOnly
    uploader.setReadOnly(_isReadOnly)
  },

  isReadOnly() {
    return _isReadOnly
  },

  /** 兼容旧设置页的本地写失败登记（新模型下写入失败会直接向调用方报错，不再静默登记） */
  getLocalWriteFailures() {
    return []
  },

  getLocalWriteFailureCount() {
    return 0
  },

  clearLocalWriteFailures() {
    // no-op：新模型不再有「云端成功、本地静默失败」这种状态
  },

  checkNamespaceChange() {
    const currentNamespace = getSetting('device.uuid') || ''
    const lastKnown = getSetting('device.lastKnownNamespace') || ''

    if (!currentNamespace) {
      return { changed: false, current: '', previous: lastKnown }
    }
    if (!lastKnown) {
      setSetting('device.lastKnownNamespace', currentNamespace)
      return { changed: false, current: currentNamespace, previous: '' }
    }
    if (currentNamespace !== lastKnown) {
      return { changed: true, current: currentNamespace, previous: lastKnown }
    }
    return { changed: false, current: currentNamespace, previous: lastKnown }
  },

  confirmNamespaceChange() {
    const currentNamespace = getSetting('device.uuid') || ''
    setSetting('device.lastKnownNamespace', currentNamespace)
  },

  async exportLocalData() {
    const keys = await listLocalKeys().catch(() => [])
    const allData = {}
    for (const key of keys) {
      const doc = await readDoc(key)
      if (doc) allData[key] = doc.value
    }
    return allData
  },

  /**
   * 读取一份文档。
   *
   * 本地命中直接返回（不触网、不阻塞）；本地没有才等远端。这样「点开一科」在绝大多数
   * 情况下是纯本地读取，与传统语义的区别只在「本地缺失」这一分支。
   */
  loadData: async (key) => {
    try {
      const doc = await readDoc(key)
      if (doc) {
        // 从旧库导入的文档 remoteUpdatedAt 为 0，也就是「不知道云端是哪一版」。
        // 这种情况下编辑会产生一个没有基线的待上传项，上传时只能判冲突。
        // 这里在后台补一次版本（不阻塞返回），让随后的保存能带上正确的 base。
        if (!doc.remoteUpdatedAt && !isLocalOnly() && networkStatus.isBrowserOnline()) {
          refreshDoc(key).catch(() => {})
        }
        return doc.value
      }
    } catch (error) {
      return formatError('本地数据加载失败: ' + error.message, 'LOCAL_LOAD_ERROR')
    }

    const result = await refreshDoc(key)
    if (result.ok) return result.value
    return formatError(result.message || '数据不存在', result.code || 'DATA_NOT_FOUND')
  },

  /**
   * 显式从远端刷新（供 socket 事件、切换日期、编辑前校验使用）。
   * 与 loadData 的区别：即使本地有值也会去问一次版本。
   */
  refreshData: async (key) => {
    return refreshDoc(key)
  },

  /**
   * 保存：写本地 + 入待发件箱，立即返回。上传由 uploader 独占，不在交互路径上。
   */
  saveData: async (key, data) => {
    try {
      const { changed } = await repo.commitDoc(key, data)
      if (changed) uploader.kick()
      return { success: true, source: 'local', changed }
    } catch (error) {
      return formatError('保存失败: ' + error.message, 'LOCAL_SAVE_ERROR')
    }
  },

  /**
   * 把某个本地文档标记为「显式覆盖云端」并排队（供「从本地迁移」使用）。
   * @param {string} key
   */
  async enqueueUpload(key) {
    try {
      return await repo.enqueueForce(key)
    } catch (error) {
      console.warn('加入上传队列失败:', error)
      return false
    }
  },

  /**
   * 断线/隐藏后的补账：不轮询，只在「重新连上」或「页面回到前台」时跑一次。
   *
   * 只取最近变化的一小段元数据（一次请求），逐键与本地记录的版本比较，仅对真正变过的
   * 键发一次正文请求。socket 正常时根本不会走到这里；它是「事件丢了」的兜底，
   * 不是周期性对账。
   *
   * @param {{limit?:number}} [options]
   */
  async catchUp(options = {}) {
    if (isLocalOnly()) return { checked: 0, refreshed: 0 }
    if (!networkStatus.isBrowserOnline()) return { checked: 0, refreshed: 0 }

    const limit = options.limit || 100
    try {
      const { items } = await kvApi.listMeta({ limit, sortBy: 'updatedAt', sortDir: 'desc' })
      let refreshed = 0
      for (const item of items) {
        const doc = await readDoc(item.key).catch(() => null)
        if (doc && item.updatedAt && doc.remoteUpdatedAt === item.updatedAt) continue
        const result = await refreshDoc(item.key)
        if (result.changed) refreshed++
      }
      return { checked: items.length, refreshed }
    } catch (error) {
      return { checked: 0, refreshed: 0, error: error.message }
    }
  },

  /**
   * 成组读取若干键（并发 3）。
   *
   * 读路径是本地优先，所以组内命中的键根本不发请求；只有本地缺失的才会打网络。
   * 主要用于「首页配置」「考勤相关」这类一次要用到好几份文档的场景，
   * 避免调用方自己串行 await 出一串瀑布。
   *
   * @param {string[]} keys
   * @returns {Promise<Record<string, *>>}
   */
  async loadGroup(keys = []) {
    const result = {}
    const CONCURRENCY = 3

    for (let i = 0; i < keys.length; i += CONCURRENCY) {
      const batch = keys.slice(i, i + CONCURRENCY)
      const values = await Promise.all(batch.map((key) => dataProvider.loadData(key)))
      batch.forEach((key, index) => {
        const value = values[index]
        if (value && value.success === false) return
        result[key] = value
      })
    }
    return result
  },

  loadKeys: async () => {
    // 键目录只用于管理页展示：本地键立即可用，不触网
    const localKeys = await listLocalKeys().catch(() => [])
    return { keys: localKeys, total_rows: localKeys.length }
  },

  async getKeyCloudUrl(key, options = {}) {
    const { migrateFromLocal = true, autoConfigureCloud = true } = options
    try {
      const provider = getSetting('server.provider')
      let serverUrl
      if (provider === 'classworkscloud' || provider === 'dual-cloud') {
        serverUrl = getEffectiveServerUrl()
      } else {
        serverUrl = getSetting('server.domain')
      }

      let siteKey = getSetting('server.siteKey')
      const machineId = getSetting('device.uuid')
      let configured = false

      if (!serverUrl || !machineId) {
        if (autoConfigureCloud) {
          if (!serverUrl) {
            serverUrl = import.meta.env.VITE_DEFAULT_KV_SERVER || 'https://kv-service.wuyuan.dev'
            setSetting('server.domain', serverUrl)
            configured = true
          }
          if (!siteKey) {
            siteKey = ''
            setSetting('server.siteKey', siteKey)
          }
          setSetting('server.provider', 'classworkscloud')
          serverUrl = getEffectiveServerUrl()
        } else {
          return formatError('云端配置无效，请检查服务器域名和设备UUID', 'CONFIG_ERROR')
        }
      }

      const authtoken = getSetting('server.kvToken')

      // 「从本地迁移数据到云端」这个勾选以前是真的会往云端写，L1 一度被剪成了静默 no-op。
      // 现在恢复，但走的是同一条写路径：标记为显式覆盖 → 真实上传 → 如实回报。
      let migrated = false
      let pendingUpload = false
      if (migrateFromLocal) {
        const accepted = await repo.enqueueForce(key).catch(() => false)
        if (accepted) {
          uploader.kick(0)
          const push = await uploader.drainUntilIdle({ timeoutMs: 3000 })
          migrated = push.uploaded > 0 && push.remaining === 0
          pendingUpload = push.remaining > 0
        }
      }

      return {
        success: true,
        url: `${serverUrl}/kv/${key}?token=${authtoken}`,
        migrated,
        pendingUpload,
        configured,
      }
    } catch (error) {
      return formatError(error.message || '获取键云端地址失败', 'CLOUD_URL_ERROR')
    }
  },

  /**
   * 把云端所有键拉一遍到本地。
   * 新模型下这只是「重建缓存 + 建立版本基线」，不涉及上传。
   */
  async syncAllToLocal() {
    if (isLocalOnly()) return formatError('当前不是云端模式', 'CONFIG_ERROR')
    if (!networkStatus.isBrowserOnline()) return formatError('网络不可用', 'NETWORK_OFFLINE')

    let skip = 0
    let total = 0
    let synced = 0
    let failed = 0
    const failedKeys = []

    try {
      for (let page = 0; page < 200; page++) {
        const { items, totalRows } = await kvApi.listMeta({
          limit: 100,
          skip,
          sortBy: 'key',
          sortDir: 'asc',
        })
        if (items.length === 0) break
        total = totalRows || total

        for (const item of items) {
          try {
            const value = await kvApi.getDoc(item.key)
            await repo.applyRemote(item.key, value, item.updatedAt, true)
            synced++
          } catch {
            failed++
            failedKeys.push(item.key)
          }
        }

        skip += items.length
        if (skip >= total) break
      }
    } catch (error) {
      return formatError(error.message || '全量同步失败', 'SYNC_ERROR')
    }

    return { success: true, synced, failed, failedKeys, total }
  },

  /**
   * 把本地待上传项推到云端，并如实汇报结果。
   *
   * 这里不返回「成功」除非队列真的清空了：每一条数字都来自实际上传事件与队列快照。
   * 旧实现点一下就直接弹「同步完成」，与真实状态无关。
   */
  async syncAllToCloud() {
    if (isLocalOnly()) return formatError('当前不是云端模式', 'CONFIG_ERROR')

    const result = await uploader.drainUntilIdle({ timeoutMs: 8000 })

    if (result.remaining === 0) {
      return {
        success: true,
        uploaded: result.uploaded,
        remaining: 0,
        conflicts: 0,
        blocked: 0,
      }
    }

    const parts = []
    if (result.uploaded) parts.push(`已上传 ${result.uploaded} 项`)
    if (result.conflicts) parts.push(`${result.conflicts} 项冲突待你确认`)
    if (result.blocked) parts.push(`${result.blocked} 项被云端拒绝`)
    const waiting = Math.max(0, result.remaining - result.conflicts - result.blocked)
    if (waiting > 0) {
      parts.push(
        result.offline
          ? `${waiting} 项仍在队列（当前离线）`
          : `${waiting} 项仍在队列，稍后自动重试`,
      )
    }

    return {
      success: false,
      uploaded: result.uploaded,
      remaining: result.remaining,
      conflicts: result.conflicts,
      blocked: result.blocked,
      error: { code: 'SYNC_INCOMPLETE', message: parts.join('；') || '仍有内容未上传' },
    }
  },

  /**
   * @param {{includeCloudCount?:boolean}} [options] 管理页需要云端总数时再发那一次请求，
   *        同步卡片只是看队列，不必为此多打一次接口。
   */
  async getSyncStatus(options = {}) {
    if (isLocalOnly()) return { mode: 'local-only' }
    const summary = await repo.getSyncSummary()
    const localCount = (await listLocalKeys().catch(() => [])).length

    let cloudCount = null
    if (options.includeCloudCount && networkStatus.isOnline()) {
      try {
        const { totalRows } = await kvApi.listMeta({
          limit: 1,
          skip: 0,
          sortBy: 'key',
          sortDir: 'asc',
        })
        cloudCount = totalRows
      } catch {
        cloudCount = null
      }
    }

    return {
      mode: 'synced',
      localCount,
      cloudCount,
      pending: summary.pending,
      uploading: summary.uploading,
      blocked: summary.blocked,
      conflicts: summary.conflicts,
      cloudAvailable: networkStatus.isServerReachable(),
    }
  },

  async loadStorageInfo() {
    const keys = await listLocalKeys().catch(() => [])
    return { keyCount: keys.length }
  },
}

export default dataProvider
