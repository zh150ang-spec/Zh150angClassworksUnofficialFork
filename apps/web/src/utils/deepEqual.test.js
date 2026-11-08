import { describe, it, expect } from 'vitest'
import { deepEqual } from '@/utils/deepEqual'

describe('deepEqual', () => {
  it('对象键顺序不影响结果', () => {
    expect(deepEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true)
  })

  it('数组顺序敏感', () => {
    expect(deepEqual([1, 2, 3], [1, 3, 2])).toBe(false)
  })

  it('对象与数组不相等', () => {
    expect(deepEqual({ 0: 'a' }, ['a'])).toBe(false)
  })

  it('多一个字段即不相等（这是「不静默丢字段」的基础）', () => {
    expect(deepEqual({ a: 1, b: 2 }, { a: 1 })).toBe(false)
  })

  it('null 与 undefined 不等，NaN 与 NaN 相等', () => {
    expect(deepEqual(null, undefined)).toBe(false)
    expect(deepEqual(Number.NaN, Number.NaN)).toBe(true)
  })

  it('嵌套结构与业务文档形状', () => {
    const a = { homework: { 语文: { content: 'P12' } }, attendance: { absent: ['张三'] } }
    const b = { homework: { 语文: { content: 'P12' } }, attendance: { absent: ['张三'] } }
    expect(deepEqual(a, b)).toBe(true)

    b.homework.语文.content = 'P13'
    expect(deepEqual(a, b)).toBe(false)
  })
})
