import { describe, it, expect } from 'vitest'
import { mergeThreeWay, applyConflictChoices, getPathKey, describePath } from '@/sync/threeWayMerge'

const base = {
  homework: {
    语文: { content: 'P12', type: 'normal' },
    数学: { content: 'P30' },
  },
  attendance: { absent: ['张三'], late: [], exclude: [] },
}

describe('mergeThreeWay', () => {
  it('两边改不同科目 → 全部自动合并，无冲突', () => {
    const local = {
      ...base,
      homework: { ...base.homework, 语文: { content: 'P13', type: 'normal' } },
    }
    const remote = { ...base, homework: { ...base.homework, 数学: { content: 'P31' } } }

    const result = mergeThreeWay(base, local, remote)

    expect(result.mergeable).toBe(true)
    expect(result.conflicts).toHaveLength(0)
    expect(result.merged.homework.语文.content).toBe('P13')
    expect(result.merged.homework.数学.content).toBe('P31')
  })

  it('两边改同一字段且不同 → 冲突，且合并结果不替用户做决定', () => {
    const local = {
      ...base,
      homework: { ...base.homework, 语文: { content: '本地版', type: 'normal' } },
    }
    const remote = {
      ...base,
      homework: { ...base.homework, 语文: { content: '云端版', type: 'normal' } },
    }

    const result = mergeThreeWay(base, local, remote)

    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0].local).toBe('本地版')
    expect(result.conflicts[0].remote).toBe('云端版')
    // 冲突路径保持 base 值，等用户选
    expect(result.merged.homework.语文.content).toBe('P12')
  })

  it('一方删除、一方修改同一条 → 冲突（不能猜谁对）', () => {
    const local = { ...base, homework: { 数学: { content: 'P30' } } }
    const remote = {
      ...base,
      homework: { ...base.homework, 语文: { content: '改过了', type: 'normal' } },
    }

    const result = mergeThreeWay(base, local, remote)

    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0].kind).toBe('mixed')
  })

  it('数组是整体叶子：两边都改考勤 → 冲突，不做元素并集', () => {
    const local = { ...base, attendance: { ...base.attendance, absent: ['张三', '李四'] } }
    const remote = { ...base, attendance: { ...base.attendance, absent: ['王五'] } }

    const result = mergeThreeWay(base, local, remote)

    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0].path).toEqual(['attendance', 'absent'])
  })

  it('只有一边改动 → 自动采纳', () => {
    const local = { ...base, attendance: { ...base.attendance, late: ['李四'] } }

    const result = mergeThreeWay(base, local, base)

    expect(result.conflicts).toHaveLength(0)
    expect(result.merged.attendance.late).toEqual(['李四'])
  })

  it('没有 base 时不允许自动合并', () => {
    const result = mergeThreeWay(null, { a: 1 }, { a: 2 })

    expect(result.mergeable).toBe(false)
    expect(result.reason).toContain('基线')
  })
})

describe('applyConflictChoices', () => {
  it('按选择分别采用本地与云端，并支持「选择删除」', () => {
    const local = { a: { x: 1, y: 2 }, b: 'local' }
    const remote = { a: { x: 9, y: 2 }, b: 'remote' }
    const result = mergeThreeWay({ a: { x: 0, y: 2 }, b: 'base' }, local, remote)

    const choices = {
      [getPathKey(['a', 'x'])]: 'local',
      [getPathKey(['b'])]: 'remote',
    }
    const merged = applyConflictChoices(result.merged, result.conflicts, choices)

    expect(merged.a.x).toBe(1)
    expect(merged.b).toBe('remote')
    expect(merged.a.y).toBe(2)
  })
})

describe('describePath', () => {
  it('把内部路径翻译成业务语言', () => {
    expect(describePath(['homework', '语文', 'content'])).toBe('语文 · 内容')
    expect(describePath(['attendance', 'absent'])).toBe('考勤 · 缺席')
    expect(describePath([])).toBe('整份数据')
  })
})
