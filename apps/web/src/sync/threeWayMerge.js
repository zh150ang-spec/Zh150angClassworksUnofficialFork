/**
 * 三方合并：base（上次同步时的云端值）/ local（本地改动）/ remote（本次读到的云端值）。
 *
 * 规则（与产品约定一致）：
 * - 只有「能证明不重叠」的改动才自动合并；
 * - 同一路径两边都改了、或一方删除一方修改 → 不猜，交给用户选；
 * - 数组作为一个整体叶子：考勤、名单、通知这类列表不做元素级自动合并，
 *   因为元素级并集无法表达删除（旧 `additiveMerge` 正是这么把删掉的项加回来的）。
 *
 * 这个函数是纯的：不读设置、不发请求、不碰存储。
 */

import { deepEqual } from '@/utils/deepEqual'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

/**
 * 收集 value 相对 base 的变更集合。
 * @param {*} base
 * @param {*} value
 * @param {string[]} path
 * @param {Map<string, {path:string[], kind:string, value?:*}>} out
 */
function collectChanges(base, value, path, out) {
  if (isPlainObject(base) && isPlainObject(value)) {
    const keys = new Set([...Object.keys(base), ...Object.keys(value)])
    for (const key of keys) {
      const nextPath = [...path, key]
      if (!(key in value)) {
        out.set(JSON.stringify(nextPath), { path: nextPath, kind: 'delete' })
      } else if (!(key in base)) {
        out.set(JSON.stringify(nextPath), { path: nextPath, kind: 'add', value: value[key] })
      } else {
        collectChanges(base[key], value[key], nextPath, out)
      }
    }
    return
  }

  if (deepEqual(base, value)) return
  out.set(JSON.stringify(path), { path, kind: 'modify', value })
}

function applyChange(root, change) {
  const path = change.path
  if (path.length === 0) return change.value

  let cursor = root
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i]
    if (!isPlainObject(cursor[segment])) {
      // 父级结构被另一边改成了非对象，无法安全落子节点
      return root
    }
    cursor = cursor[segment]
  }

  const last = path[path.length - 1]
  if (change.kind === 'delete') {
    delete cursor[last]
  } else {
    cursor[last] = clone(change.value)
  }
  return root
}

/**
 * @param {*} base 上次同步时的云端值；未知时传 null（此时无法合并）
 * @param {*} local
 * @param {*} remote
 * @returns {{mergeable:boolean, merged?:*, conflicts:Array, autoMerged:number, reason?:string}}
 */
export function mergeThreeWay(base, local, remote) {
  if (base === null || base === undefined) {
    return { mergeable: false, conflicts: [], autoMerged: 0, reason: '没有共同基线，无法自动合并' }
  }

  const localChanges = new Map()
  const remoteChanges = new Map()
  collectChanges(base, local, [], localChanges)
  collectChanges(base, remote, [], remoteChanges)

  const conflicts = []
  const merged = clone(base)
  let autoMerged = 0
  const handled = new Set()

  // 先处理「一方删除了整棵子树，另一方在子树内部改动」。
  // 这类冲突的路径不同（delete 在父级、modify 在子级），普通逐路径比较会漏判，
  // 结果就是一边把父级删掉、另一边往已删除的父级里写，静默丢内容。
  const collectSubtreeConflicts = (deletes, others) => {
    for (const [deleteKey, change] of deletes) {
      if (change.kind !== 'delete') continue
      for (const [otherKey, otherChange] of others) {
        if (handled.has(otherKey)) continue
        // 子树内的删除与子树本身的删除是兼容的，不算冲突
        if (otherChange.kind === 'delete') continue
        const isChild = change.path.every((segment, index) => otherChange.path[index] === segment)
        if (!isChild || otherChange.path.length <= change.path.length) continue

        handled.add(deleteKey)
        handled.add(otherKey)
        conflicts.push({
          path: change.path,
          kind: 'mixed',
          base: pathGet(base, change.path),
          local: pathGet(local, change.path),
          remote: pathGet(remote, change.path),
        })
      }
    }
  }

  collectSubtreeConflicts(localChanges, remoteChanges)
  collectSubtreeConflicts(remoteChanges, localChanges)

  const allKeys = new Set([...localChanges.keys(), ...remoteChanges.keys()])
  for (const key of allKeys) {
    if (handled.has(key)) continue
    const left = localChanges.get(key)
    const right = remoteChanges.get(key)

    if (left && !right) {
      applyChange(merged, left)
      autoMerged++
      continue
    }
    if (!left && right) {
      applyChange(merged, right)
      autoMerged++
      continue
    }

    // 两边都有改动：完全一致就只落一次，否则冲突
    if (left.kind === right.kind && deepEqual(left.value, right.value)) {
      applyChange(merged, left)
      autoMerged++
      continue
    }

    conflicts.push({
      path: left.path,
      kind: left.kind === right.kind ? left.kind : 'mixed',
      base: pathGet(base, left.path),
      local: pathGet(local, left.path),
      remote: pathGet(remote, left.path),
    })
  }

  return { mergeable: true, merged, conflicts, autoMerged }
}

function pathGet(root, path) {
  let cursor = root
  for (const segment of path) {
    if (!isPlainObject(cursor) || !(segment in cursor)) return undefined
    cursor = cursor[segment]
  }
  return cursor
}

/** 在「自动合并结果」上按用户在冲突项里的选择落值，得到最终文档 */
export function applyConflictChoices(merged, conflicts, choices) {
  const result = clone(merged)
  for (const conflict of conflicts) {
    const choice = choices[getPathKey(conflict.path)] || 'local'
    const value = choice === 'remote' ? conflict.remote : conflict.local
    const path = conflict.path
    if (value === undefined) {
      // 该侧是删除
      let cursor = result
      for (let i = 0; i < path.length - 1; i++) {
        if (!isPlainObject(cursor[path[i]])) return result
        cursor = cursor[path[i]]
      }
      delete cursor[path[path.length - 1]]
      continue
    }
    applyChange(result, { path, kind: 'modify', value })
  }
  return result
}

export function getPathKey(path) {
  return JSON.stringify(path)
}

const SUBJECT_LABELS = {
  content: '内容',
  type: '类型',
  name: '名称',
  tags: '标签',
}

/** 把内部路径翻译成老师看得懂的短句，避免在弹窗里出现 JSON 字段名 */
export function describePath(path) {
  if (!Array.isArray(path) || path.length === 0) return '整份数据'

  if (path[0] === 'homework') {
    const subject = path[1] || ''
    const rest = path.slice(2).map((segment) => SUBJECT_LABELS[segment] || segment)
    return rest.length ? `${subject} · ${rest.join(' · ')}` : subject
  }

  if (path[0] === 'attendance') {
    const labels = { absent: '缺席', late: '迟到', exclude: '不参与' }
    return `考勤 · ${labels[path[1]] || path[1] || ''}`
  }

  return path.join(' · ')
}
