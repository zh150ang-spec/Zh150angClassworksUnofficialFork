/**
 * 数值型设置的范围守卫。
 *
 * 背景：设置页的「左右带加减」控件曾经靠正则解析 validate 源码来推断范围，
 * 对没有 validate 或写成 `value >= 1 && value` 的项会静默退化成 0~100。
 * 结果是默认值 300 的项一打开就超范围、加号按不动，看起来像控件被删了。
 *
 * 现在范围必须在定义里显式写死；这组断言就是防止有人新增数值设置时忘记声明。
 */

import { describe, it, expect } from 'vitest'
import { settingsDefinitions } from '@/utils/settings'

const numberEntries = Object.entries(settingsDefinitions).filter(
  ([, definition]) => definition && definition.type === 'number',
)

describe('数值型设置的范围定义', () => {
  it('至少存在一个数值型设置（防止筛选条件写错导致空跑）', () => {
    expect(numberEntries.length).toBeGreaterThan(0)
  })

  it('每一项都显式声明 min / max / step', () => {
    for (const [key, definition] of numberEntries) {
      expect(Number.isFinite(definition.min), `${key} 缺少 min`).toBe(true)
      expect(Number.isFinite(definition.max), `${key} 缺少 max`).toBe(true)
      expect(Number.isFinite(definition.step), `${key} 缺少 step`).toBe(true)
    }
  })

  it('min < max 且 step > 0', () => {
    for (const [key, definition] of numberEntries) {
      expect(definition.min, `${key} 范围非法`).toBeLessThan(definition.max)
      expect(definition.step, `${key} 步长非法`).toBeGreaterThan(0)
    }
  })

  it('默认值落在范围内，且能通过 validate', () => {
    for (const [key, definition] of numberEntries) {
      expect(definition.default, `${key} 默认值小于 min`).toBeGreaterThanOrEqual(definition.min)
      expect(definition.default, `${key} 默认值大于 max`).toBeLessThanOrEqual(definition.max)
      if (typeof definition.validate === 'function') {
        expect(definition.validate(definition.default), `${key} 默认值未通过 validate`).toBe(true)
      }
    }
  })
})
