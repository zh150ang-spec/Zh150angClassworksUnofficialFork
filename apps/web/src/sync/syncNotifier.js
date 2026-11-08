/**
 * 冲突提示。
 *
 * 只做一件事：把「同一份数据两端都改了」变成用户看得懂的一次询问。
 * 不自动合并、不静默覆盖——这两个动作都可能让必要内容消失。
 *
 * 同一 key 只提示一次；用户做出选择后才允许再次提示。
 */

import messageService from '@/utils/message'
import * as repo from '@/data/documentRepository'
import { kick, onSyncEvent } from '@/sync/uploader'

let installed = false
const notified = new Set()

function describeKey(key) {
  const match = /^classworks-data-(\d{4})(\d{2})(\d{2})$/.exec(key)
  if (match) return `${match[1]}-${match[2]}-${match[3]} 的作业板`
  return '这项数据'
}

function describe(conflict) {
  const name = describeKey(conflict.key)
  if (conflict.remoteMissing) {
    return `${name}在云端已被删除，但本机还有未保存到云端的修改。请确认保留哪一份——自动处理可能丢内容。`
  }
  return `${name}在云端和本机都有改动。自动合并可能丢失内容，请选择保留哪一份。`
}

export async function notifyConflict(key) {
  if (notified.has(key)) return
  const conflict = await repo.getConflict(key)
  if (!conflict) return

  notified.add(key)
  messageService.warning('数据冲突', describe(conflict), {
    // 结果尚未落地，必须常驻到用户做出选择
    timeout: -1,
    closable: false,
    actions: [
      {
        label: '使用云端',
        color: 'primary',
        variant: 'flat',
        onClick: async () => {
          await repo.resolveWithRemote(key)
          notified.delete(key)
        },
      },
      {
        label: '使用本地',
        color: 'warning',
        variant: 'flat',
        onClick: async () => {
          await repo.resolveWithLocal(key)
          notified.delete(key)
          kick(0)
        },
      },
    ],
  })
}

export function initSyncNotifier() {
  if (installed) return
  installed = true
  onSyncEvent((event) => {
    if (event.type === 'conflict') notifyConflict(event.key).catch(() => {})
    if (event.type === 'blocked') {
      const reason = event.reason === 'auth' ? '访问凭证已失效' : '云端拒绝了这次写入'
      messageService.error('同步暂停', `${reason}，数据已保存在本机。请在设置中检查后重试。`, {
        timeout: 8000,
      })
    }
  })
}
