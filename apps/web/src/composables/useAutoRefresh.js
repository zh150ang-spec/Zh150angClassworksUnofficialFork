import { ref, onBeforeUnmount } from 'vue'
import { getSetting } from '@/utils/settings'
import { needsCloudSetup } from '@/utils/cloudConfig'

/**
 * 自动刷新调度 composable
 *
 * 根据 refresh.auto / refresh.interval 设置项，
 * 周期性触发数据下载（除非满足跳过条件）。
 *
 * 设计原则：
 * - 状态自管（refreshInterval）
 * - 外部依赖（shouldSkipRefresh / downloadData / loadPersistentNotifications）
 *   通过 setAutoRefreshContext 延迟绑定
 * - 定时器在 onBeforeUnmount 自动清理
 * - 不自动注册 onMounted，由外部在合适时机调用 setupAutoRefresh()
 *
 * 外部依赖说明：
 * - shouldSkipRefresh()：返回 true 时跳过本次刷新
 * - refreshData()：可选，先向远端确认版本（L1 起读路径本地优先，缺了它只会读到旧缓存）
 * - downloadData()：触发数据下载
 * - loadPersistentNotifications()：触发通知列表刷新
 *
 * 安全保证：
 * - ctx 未设置时，setupAutoRefresh 静默返回
 * - 重新调用 setupAutoRefresh 时，会先清理旧定时器
 */
export function useAutoRefresh() {
  // own 状态（用 ref 而非挂在外部 state 上）
  const refreshInterval = ref(null)

  // 延迟绑定的外部上下文
  let ctx = null

  const setAutoRefreshContext = (context) => {
    ctx = context
  }

  const setupAutoRefresh = () => {
    if (!ctx) return
    const autoRefresh = getSetting('refresh.auto')
    const interval = getSetting('refresh.interval')
    if (refreshInterval.value) {
      clearInterval(refreshInterval.value)
      refreshInterval.value = null
    }
    if (autoRefresh) {
      refreshInterval.value = setInterval(async () => {
        // 云端尚未配置完成时不发请求；配置完成后 updateSettings 会重新调用 setupAutoRefresh
        if (needsCloudSetup()) return
        if (!ctx.shouldSkipRefresh()) {
          // L1：downloadData 只读本地缓存，必须先把远端的版本变化拉下来。
          // refreshData 不存在时退化为纯本地读取（不影响纯本地模式）。
          if (typeof ctx.refreshData === 'function') {
            try {
              await ctx.refreshData()
            } catch (e) {
              console.warn('自动刷新远端数据失败:', e)
            }
          }
          ctx.downloadData()
          ctx.loadPersistentNotifications()
        }
      }, interval * 1000)
    }
  }

  // 自动清理定时器
  onBeforeUnmount(() => {
    if (refreshInterval.value) {
      clearInterval(refreshInterval.value)
      refreshInterval.value = null
    }
  })

  return {
    refreshInterval,
    setAutoRefreshContext,
    setupAutoRefresh,
  }
}
