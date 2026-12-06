/**
 * 冲突弹窗的状态（模块级 reactive，不引入额外 store 文件）。
 *
 * 为什么不用 snackbar：冲突意味着「两条真实内容只能留一条」，必须阻断并且不可误关。
 * 同时这里承载「合并预览」：先让用户看到会合成什么，再确认上传。
 */

import { reactive } from 'vue'
import * as repo from '@/data/documentRepository'
import { kick } from '@/sync/uploader'
import { mergeThreeWay, applyConflictChoices, getPathKey } from '@/sync/threeWayMerge'

export const conflictState = reactive({
  visible: false,
  key: null,
  conflict: null,
  mergeable: false,
  merged: null,
  conflicts: [],
  autoMerged: 0,
  choices: {},
  reason: '',
})

const resolvedListeners = new Set()

/** 订阅「冲突已解决」，让页面重新读取本地值（例如作业板） */
export function onConflictResolved(listener) {
  resolvedListeners.add(listener)
  return () => resolvedListeners.delete(listener)
}

function emitResolved(key) {
  resolvedListeners.forEach((listener) => {
    try {
      listener(key)
    } catch (error) {
      console.warn('冲突解决回调出错:', error)
    }
  })
}

export async function openConflict(key) {
  if (conflictState.visible && conflictState.key === key) return

  const conflict = await repo.getConflict(key)
  if (!conflict) return

  const result = mergeThreeWay(conflict.base, conflict.local, conflict.remote)
  const choices = {}
  // 默认采用本地：这是「我改的东西不能凭空消失」的直觉；
  // 但每一项都看得见云端值，用户可以直接翻。
  for (const item of result.conflicts) {
    choices[getPathKey(item.path)] = 'local'
  }

  Object.assign(conflictState, {
    visible: true,
    key,
    conflict,
    mergeable: result.mergeable,
    merged: result.merged || null,
    conflicts: result.conflicts || [],
    autoMerged: result.autoMerged || 0,
    choices,
    reason: result.reason || '',
  })
}

export function closeConflict() {
  conflictState.visible = false
}

export async function resolveWithRemote() {
  const key = conflictState.key
  if (!key) return
  await repo.resolveWithRemote(key)
  closeConflict()
  emitResolved(key)
}

export async function resolveWithLocal() {
  const key = conflictState.key
  if (!key) return
  await repo.resolveWithLocal(key)
  closeConflict()
  kick(0)
  emitResolved(key)
}

export async function resolveWithMerge() {
  const key = conflictState.key
  if (!key || !conflictState.mergeable) return
  const merged = applyConflictChoices(
    conflictState.merged,
    conflictState.conflicts,
    conflictState.choices,
  )
  await repo.resolveWithMerge(key, merged)
  closeConflict()
  kick(0)
  emitResolved(key)
}
