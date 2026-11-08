/**
 * 同步辅助工具：分页加载全部键名 + 并发执行器
 * 抽取自 dataProvider 和 backgroundSync 的重复实现，保持策略一致
 */

// 分页加载全部键名时单页大小（突破单次 1000 条限制）
export const KEYS_PAGE_SIZE = 1000

// 页数上限：任何异常分页（服务端忽略 skip、键数暴涨）都不得变成死循环
const MAX_KEY_PAGES = 500

// 批量并发执行时的默认并发度
export const SYNC_CONCURRENCY = 5

/**
 * 分页加载全部键名（突破单次 1000 限制）。
 *
 * 旧实现以 `total_rows` 作为终止条件，但 `/kv/_keys` 的 `total_rows` 恒等于**当页长度**
 * 而不是总数（线上实机已验证），于是第一页之后 `allKeys.length >= totalRows` 恒真、立即 break，
 * 键数超过单页时永久漏同步。同时若服务端把单页上限压到小于 KEYS_PAGE_SIZE，
 * `keys.length < KEYS_PAGE_SIZE` 也会让循环在第一页就结束。
 *
 * 现在只依赖一个事实：**返回空页即到底**。skip 按实际返回条数推进（服务端可能自行压小页大小），
 * 并对重复键去重；若某页没有带来任何新键，说明服务端未按 skip 翻页，立即停止而不是空转到上限。
 *
 * @param {Function} loadFn - 接收 {limit, skip} 参数、返回 {keys, success} 的函数
 * @returns {Promise<{keys: string[], success: boolean} | null>}
 */
export async function loadAllKeys(loadFn) {
  const keys = new Set()
  let skip = 0

  for (let page = 0; page < MAX_KEY_PAGES; page++) {
    const result = await loadFn({ limit: KEYS_PAGE_SIZE, skip }).catch(() => null)
    if (!result || result.success === false) return null

    const pageKeys = result.keys || []
    if (pageKeys.length === 0) break

    const before = keys.size
    for (const key of pageKeys) keys.add(key)
    if (keys.size === before) break

    skip += pageKeys.length
  }

  return { keys: [...keys], success: true }
}

/**
 * 并发执行器：分批 Promise.all，批内并发、批间串行
 * @param {Array} items - 待处理项数组
 * @param {number} limit - 每批并发数
 * @param {Function} operation - 对每个项执行的异步函数
 * @returns {Promise<Array>} 所有操作的结果数组
 */
export async function runWithConcurrency(items, limit, operation) {
  const results = []
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit)
    const batchResults = await Promise.all(batch.map(operation))
    results.push(...batchResults)
  }
  return results
}
