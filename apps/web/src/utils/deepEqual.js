/**
 * 深比较：对象键顺序不敏感，数组顺序敏感。
 *
 * 替代 computeDataHash 作为「内容是否相同」的判据。DJB2 是 32 位哈希，虽然成对比较时
 * 碰撞概率约 2^-32 可以忽略，但「相等就跳过写」这种策略一旦用哈希表达，后续很容易
 * 被误用到集合/版本号场景。这里直接比较值，语义明确。
 *
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
export function deepEqual(a, b) {
  if (a === b) return true

  // NaN === NaN 为 false，但作为文档值应视为相等
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isNaN(a) && Number.isNaN(b)
  }

  if (a === null || b === null) return false
  if (typeof a !== 'object' || typeof b !== 'object') return false

  const aIsArray = Array.isArray(a)
  if (aIsArray !== Array.isArray(b)) return false

  if (aIsArray) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }

  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false

  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (!deepEqual(a[key], b[key])) return false
  }
  return true
}
