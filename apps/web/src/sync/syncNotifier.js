/**
 * 同步提示。
 *
 * 冲突交给模态弹窗（`ConflictResolutionDialog`）：它承载「合并预览 + 三选一」，
 * 并且不可误关。这里只负责在冲突产生时把弹窗叫起来，以及在上传被云端拒绝时提示一次。
 */

import messageService from '@/utils/message'
import { onSyncEvent } from '@/sync/uploader'
import { openConflict } from '@/sync/conflictStore'

let installed = false

export function installSyncNotifier() {
  if (installed) return
  installed = true

  onSyncEvent((event) => {
    if (event.type === 'conflict') {
      openConflict(event.key).catch((error) => {
        console.warn('打开冲突弹窗失败:', error)
      })
    }

    if (event.type === 'blocked') {
      const reason = event.reason === 'auth' ? '访问凭证已失效' : '云端拒绝了这次写入'
      messageService.error('同步暂停', `${reason}，数据已保存在本机。请在设置中检查后重试。`, {
        timeout: 8000,
      })
    }
  })
}
