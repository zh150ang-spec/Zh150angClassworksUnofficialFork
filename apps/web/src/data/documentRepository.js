/**
 * 文档仓库：本地唯一读写入口。
 *
 * 模型（重要，和旧的 local-first 表述不同）：
 * - **云端是共识，本地是缓存 + 待发件箱。**
 * - `documents.value` 是本地当前值；`documents.remoteUpdatedAt` 是「上次确认过的云端版本时间」，
 *   为 0 表示未知（例如刚从旧库导入）。
 * - `outbox.base` 是「上次成功同步时的云端值」。有 base 才能判断「远端这次变化是谁改的」，
 *   也才能避免把陈旧本地值当成新意图传上去。没有 base 的 outbox 只可能是首次创建。
 * - 一次 commit 只做两件事：写文档、写/更新该 key 的 outbox 行（同一事务）。
 *   云端上传由 uploader 独占，仓库这里不发任何网络请求。
 */

import { ensureMigrated, getDb, getPartition, recordId } from '@/data/syncDb'
import { deepEqual } from '@/utils/deepEqual'

function newOpId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `op-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * 落库前把值变成纯 JSON 数据。
 *
 * 调用方传进来的是 Vue 的 reactive proxy（`state.boardData`），IndexedDB 的结构化克隆
 * 无法克隆 Proxy，会直接抛 DataCloneError。业务文档本来就是 JSON 形状，
 * 走一次 JSON 往返既解决代理问题，也让「存进去的」与「发出去的」完全一致。
 */
function toPlain(value) {
  if (value === null || typeof value !== 'object') return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch (error) {
    console.warn('文档无法序列化，按原值写入:', error)
    return value
  }
}

/** 读取本地文档；不存在返回 null */
export async function readDoc(key) {
  await ensureMigrated()
  const db = await getDb()
  const record = await db.get('documents', recordId(getPartition(), key))
  return record || null
}

/** 只读本地键名列表（不含分区前缀） */
export async function listLocalKeys() {
  await ensureMigrated()
  const db = await getDb()
  const partition = getPartition()
  const records = await db.getAllFromIndex('documents', 'by-partition', partition)
  return records.map((record) => record.key)
}

export async function getOutbox(key) {
  const db = await getDb()
  return (await db.get('outbox', recordId(getPartition(), key))) || null
}

/**
 * 提交一次本地修改。
 *
 * 语义刻意保持和旧 `saveData(key, 整份文档)` 一致：**整份覆盖**。原因是当前 UI
 * （`index.vue`）把 `boardData` 当作唯一工作副本整体回写，调用方并不持有「我开始编辑时的快照」，
 * 仓库层拿不到可靠的基线，做路径级合并只能靠猜——那正是旧 `mergeData` 的问题来源。
 *
 * 与云端的三方比较发生在 uploader：base / remote / desired。那里三方都有，才谈得上合并或冲突。
 *
 * @param {string} key
 * @param {*} value
 * @returns {Promise<{changed:boolean, queued:boolean}>}
 */
export async function commitDoc(key, value) {
  await ensureMigrated()
  const plain = toPlain(value)
  const db = await getDb()
  const partition = getPartition()
  const id = recordId(partition, key)

  const tx = db.transaction(['documents', 'outbox'], 'readwrite')
  const docs = tx.objectStore('documents')
  const outbox = tx.objectStore('outbox')

  const doc = await docs.get(id)
  const existing = await outbox.get(id)

  if (doc && deepEqual(doc.value, plain)) {
    await tx.done
    return { changed: false, queued: Boolean(existing) }
  }

  // base 只在「本客户端知道云端当时是什么」时才存在：
  // 已经在待发件箱里 → 沿用第一次进入 dirty 时的 base；
  // 本地干净且确认过远程版本 → 当前值就是云端值；
  // 从未确认（remoteUpdatedAt=0）→ 没有 base，只能按「首次创建」处理。
  const base = existing ? existing.base : doc && doc.remoteUpdatedAt ? doc.value : null
  const baseUpdatedAt = existing ? existing.baseUpdatedAt : doc?.remoteUpdatedAt || null

  await docs.put({
    id,
    partition,
    key,
    value: plain,
    remoteUpdatedAt: doc?.remoteUpdatedAt || 0,
    dirty: true,
    localSeq: (doc?.localSeq || 0) + 1,
    updatedAt: Date.now(),
  })

  await outbox.put({
    id,
    partition,
    key,
    desired: plain,
    base,
    baseUpdatedAt,
    // 新编辑换新 opId；同一次重试复用（供日志与未来幂等使用）
    opId: newOpId(),
    seq: (existing?.seq || 0) + 1,
    state: 'pending',
    attempts: existing?.attempts || 0,
    // 关键：新编辑不得清零退避，否则持续打字会让网络故障风暴重现
    nextAttemptAt: existing?.nextAttemptAt || 0,
    // 「迁移/覆盖」意图必须跟随这一行直到投递成功：用户在对话框里明确选择了
    // 「把本地这份推到云端」，中途再编辑一次不应让它退回普通合并流程。
    force: Boolean(existing?.force),
    lastError: null,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
  })

  await tx.done
  return { changed: true, queued: true }
}

/**
 * 把某个本地文档标记为「用户显式要求覆盖云端」并排队。
 *
 * 只用于「从本地迁移到云端」这类用户主动确认的动作。普通编辑不会走这里：
 * 普通编辑必须先有 base 才能安全上传，否则会把别人的改动盖掉。
 *
 * @param {string} key
 * @returns {Promise<boolean>} 本地是否存在该文档
 */
export async function enqueueForce(key) {
  await ensureMigrated()
  const db = await getDb()
  const partition = getPartition()
  const id = recordId(partition, key)

  const doc = await db.get('documents', id)
  if (!doc) return false

  const existing = await db.get('outbox', id)
  await db.put('outbox', {
    id,
    partition,
    key,
    desired: doc.value,
    base: null,
    baseUpdatedAt: null,
    opId: newOpId(),
    seq: (existing?.seq || 0) + 1,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    force: true,
    lastError: null,
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
  })
  return true
}

/**
 * 应用一次远端读取结果。
 *
 * 四种结局：
 * - 本地没有待上传改动 → 直接覆盖本地（云端为准），并记录 remoteUpdatedAt；
 * - 待上传的 desired 已经等于远端 → 说明这次写其实已经落地（超时重发、或别的路径写入），ACK；
 * - 远端仍等于 base → 别人没改过，本地继续待上传，仅把 base 的版本时间前移；
 * - 远端有值但没有 base（无法证明我们不会覆盖别人的改动）或值已被改过，或远端不存在而本地有改动
 *   → 冲突：保持本地不动，把远端值存进 conflicts 等用户决定。
 *
 * @param {string} key
 * @param {*} remoteValue
 * @param {number} remoteUpdatedAt 毫秒时间戳；未知传 0
 * @param {boolean} remoteExists 远端是否还存在（false 表示整键已被删除）
 * @returns {Promise<{applied:boolean, ack?:boolean, conflict?:boolean, unchanged?:boolean}>}
 */
export async function applyRemote(
  key,
  remoteValue,
  remoteUpdatedAt = 0,
  remoteExists = true,
  expectedSeq,
) {
  const db = await getDb()
  const partition = getPartition()
  const id = recordId(partition, key)

  const tx = db.transaction(['documents', 'outbox', 'conflicts'], 'readwrite')
  const docs = tx.objectStore('documents')
  const outbox = tx.objectStore('outbox')
  const conflicts = tx.objectStore('conflicts')

  const doc = await docs.get(id)
  const pending = await outbox.get(id)

  if (!remoteExists) {
    if (pending) {
      await outbox.put({ ...pending, state: 'conflict', updatedAt: Date.now() })
      await conflicts.put({
        id,
        partition,
        key,
        base: pending.base,
        local: pending.desired,
        remote: null,
        remoteUpdatedAt: 0,
        remoteMissing: true,
        createdAt: Date.now(),
      })
      await tx.done
      return { applied: false, conflict: true }
    }
    // 本地没有改动时，远端删除就删除本地缓存
    if (doc) await docs.delete(id)
    await tx.done
    return { applied: Boolean(doc) }
  }

  if (!doc) {
    await docs.put({
      id,
      partition,
      key,
      value: remoteValue,
      remoteUpdatedAt,
      dirty: false,
      localSeq: 0,
      updatedAt: Date.now(),
    })
    await tx.done
    return { applied: true }
  }

  if (!pending) {
    const changed = !deepEqual(doc.value, remoteValue)
    if (changed || doc.remoteUpdatedAt !== remoteUpdatedAt) {
      await docs.put({
        ...doc,
        value: remoteValue,
        remoteUpdatedAt,
        dirty: false,
        updatedAt: Date.now(),
      })
    }
    await tx.done
    return changed ? { applied: true } : { applied: false, unchanged: true }
  }

  if (deepEqual(pending.desired, remoteValue)) {
    // 远端已经是我们要写的内容：这次上传不必再发。
    // 但如果读取期间用户又改了一版（seq 变了），不能把新的待上传项一起清掉。
    if (expectedSeq !== undefined && pending.seq !== expectedSeq) {
      await docs.put({ ...doc, remoteUpdatedAt, updatedAt: Date.now() })
      await tx.done
      return { applied: false, unchanged: true }
    }
    await docs.put({
      ...doc,
      value: remoteValue,
      remoteUpdatedAt,
      dirty: false,
      updatedAt: Date.now(),
    })
    await outbox.delete(id)
    await conflicts.delete(id)
    await tx.done
    return { applied: false, ack: true }
  }

  if (pending.base === null || pending.base === undefined) {
    // 没有基线，就无法证明「这次上传不会覆盖别人的改动」——不能盲写
    await outbox.put({ ...pending, state: 'conflict', updatedAt: Date.now() })
    await conflicts.put({
      id,
      partition,
      key,
      base: null,
      local: pending.desired,
      remote: remoteValue,
      remoteUpdatedAt,
      createdAt: Date.now(),
    })
    await tx.done
    return { applied: false, conflict: true }
  }

  if (deepEqual(pending.base, remoteValue)) {
    // 远端仍是上次见到的基线：本地改动可以继续上传，顺带把版本时间前移到最新
    await docs.put({ ...doc, remoteUpdatedAt, updatedAt: Date.now() })
    await outbox.put({ ...pending, baseUpdatedAt: remoteUpdatedAt, updatedAt: Date.now() })
    await tx.done
    return { applied: false, unchanged: true }
  }

  await outbox.put({ ...pending, state: 'conflict', updatedAt: Date.now() })
  await conflicts.put({
    id,
    partition,
    key,
    base: pending.base,
    local: pending.desired,
    remote: remoteValue,
    remoteUpdatedAt,
    createdAt: Date.now(),
  })
  await tx.done
  return { applied: false, conflict: true }
}

/**
 * 上传成功后落账。
 *
 * 关键：只有在「上传的正是当前这一版」时才清空待发件箱。若上传期间用户又改了一版
 * （`seq` 变了），必须保留新的 `desired`，并把它的 `base` 前移到刚刚上传成功的内容——
 * 否则下一轮会因为「远端已变、基线还是旧的」而被判成冲突，表现为「连续打字丢一次修改」。
 *
 * @param {string} key
 * @param {number} remoteUpdatedAt 本次写入后服务端返回的版本时间
 * @param {{seq?:number, value?:*}} [uploaded] 本次实际写入的内容与其序号
 */
export async function markSynced(key, remoteUpdatedAt, uploaded = {}) {
  const db = await getDb()
  const partition = getPartition()
  const id = recordId(partition, key)

  const tx = db.transaction(['documents', 'outbox', 'conflicts'], 'readwrite')
  const docs = tx.objectStore('documents')
  const outbox = tx.objectStore('outbox')

  const doc = await docs.get(id)
  const pending = await outbox.get(id)

  if (doc) {
    await docs.put({
      ...doc,
      remoteUpdatedAt,
      dirty: Boolean(pending && pending.seq !== uploaded.seq),
      updatedAt: Date.now(),
    })
  }

  if (pending) {
    if (uploaded.seq !== undefined && pending.seq !== uploaded.seq) {
      // 还有更新的一版没传：把它基于刚写成功的内容重新排队
      await outbox.put({
        ...pending,
        base: uploaded.value === undefined ? pending.base : uploaded.value,
        baseUpdatedAt: remoteUpdatedAt,
        state: 'pending',
        nextAttemptAt: 0,
        lastError: null,
        updatedAt: Date.now(),
      })
      await tx.done
      return
    }
    await outbox.delete(id)
  }

  await tx.objectStore('conflicts').delete(id)
  await tx.done
}

/** 仅更新待发件箱的调度字段（状态、退避、错误） */
export async function patchOutbox(key, patch) {
  const db = await getDb()
  const id = recordId(getPartition(), key)
  const existing = await db.get('outbox', id)
  if (!existing) return null
  const next = { ...existing, ...patch, updatedAt: Date.now() }
  await db.put('outbox', next)
  return next
}

/** 取出到期的待上传项（按创建时间先后，同 key 只有一个） */
export async function listDueOutbox(now = Date.now(), limit = 20) {
  const db = await getDb()
  const all = await db.getAllFromIndex('outbox', 'by-partition', getPartition())
  return all
    .filter((item) => item.state === 'pending' && (item.nextAttemptAt || 0) <= now)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .slice(0, limit)
}

export async function listConflicts() {
  const db = await getDb()
  return db.getAllFromIndex('conflicts', 'by-created-at', IDBKeyRange.lowerBound(0))
}

export async function getConflict(key) {
  const db = await getDb()
  return (await db.get('conflicts', recordId(getPartition(), key))) || null
}

/** 冲突决议：沿用云端 */
export async function resolveWithRemote(key) {
  const db = await getDb()
  const id = recordId(getPartition(), key)
  const tx = db.transaction(['documents', 'outbox', 'conflicts'], 'readwrite')
  const conflict = await tx.objectStore('conflicts').get(id)
  if (!conflict) {
    await tx.done
    return false
  }
  const doc = await tx.objectStore('documents').get(id)
  if (doc) {
    await tx.objectStore('documents').put({
      ...doc,
      value: conflict.remote,
      remoteUpdatedAt: conflict.remoteUpdatedAt,
      dirty: false,
      updatedAt: Date.now(),
    })
  }
  await tx.objectStore('outbox').delete(id)
  await tx.objectStore('conflicts').delete(id)
  await tx.done
  return true
}

/** 冲突决议：以本地覆盖云端（把 base 前移到远端值，下一次上传就是一次明确的覆盖） */
export async function resolveWithLocal(key) {
  const db = await getDb()
  const id = recordId(getPartition(), key)
  const tx = db.transaction(['outbox', 'conflicts'], 'readwrite')
  const conflict = await tx.objectStore('conflicts').get(id)
  if (!conflict) {
    await tx.done
    return false
  }
  const pending = await tx.objectStore('outbox').get(id)
  if (pending) {
    await tx.objectStore('outbox').put({
      ...pending,
      base: conflict.remote,
      baseUpdatedAt: conflict.remoteUpdatedAt,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      updatedAt: Date.now(),
    })
  }
  await tx.objectStore('conflicts').delete(id)
  await tx.done
  return true
}

/** 冲突决议：以合并结果为准（自动合并部分已由纯函数算好，用户只决定冲突项） */
export async function resolveWithMerge(key, mergedValue) {
  await ensureMigrated()
  const db = await getDb()
  const partition = getPartition()
  const id = recordId(partition, key)
  const plain = toPlain(mergedValue)

  const tx = db.transaction(['documents', 'outbox', 'conflicts'], 'readwrite')
  const conflicts = tx.objectStore('conflicts')
  const conflict = await conflicts.get(id)
  if (!conflict) {
    await tx.done
    return false
  }

  const doc = await tx.objectStore('documents').get(id)
  if (doc) {
    await tx.objectStore('documents').put({
      ...doc,
      value: plain,
      remoteUpdatedAt: conflict.remoteUpdatedAt,
      dirty: true,
      updatedAt: Date.now(),
    })
  }

  const pending = await tx.objectStore('outbox').get(id)
  await tx.objectStore('outbox').put({
    id,
    partition,
    key,
    desired: plain,
    // 合并结果是以「本次读到的云端值」为基线算出来的，所以 base 就是它
    base: conflict.remote,
    baseUpdatedAt: conflict.remoteUpdatedAt,
    opId: pending?.opId || newOpId(),
    seq: (pending?.seq || 0) + 1,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    force: false,
    lastError: null,
    createdAt: pending?.createdAt || Date.now(),
    updatedAt: Date.now(),
  })

  await conflicts.delete(id)
  await tx.done
  return true
}

/** 待同步统计（状态指示器用） */
export async function getSyncSummary() {
  const db = await getDb()
  const items = await db.getAllFromIndex('outbox', 'by-partition', getPartition())
  const conflicts = await db.getAllFromIndex(
    'conflicts',
    'by-created-at',
    IDBKeyRange.lowerBound(0),
  )
  return {
    pending: items.filter((item) => item.state === 'pending').length,
    uploading: items.filter((item) => item.state === 'uploading' || item.state === 'verifying')
      .length,
    blocked: items.filter((item) => item.state === 'blocked' || item.state === 'paused-auth')
      .length,
    conflicts: conflicts.length,
    total: items.length,
  }
}
