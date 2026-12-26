import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * MDI 图标子集守卫。
 *
 * 图标字体改为 apps/web/src/styles/mdi-subset.css（由 scripts/build-mdi-subset.py 按需生成，
 * 内联 woff2，只含源码与 Vuetify 默认图标实际引用的图标）。
 * 新增图标后若忘记重新生成，这里会失败并列出缺失名单。
 */
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const css = readFileSync(resolve(WEB_ROOT, 'src/styles/mdi-subset.css'), 'utf8')
const vuetify = readFileSync(resolve(WEB_ROOT, 'src/plugins/vuetify.js'), 'utf8')

const stripComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')

const walk = (dir) => {
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === 'dist' || name === 'node_modules' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.(js|mjs|vue)$/.test(name) && !name.endsWith('.test.js')) out.push(full)
  }
  return out
}

describe('MDI 图标子集守卫', () => {
  it('vuetify 只引入子集 CSS，不再引入 @mdi/font 全量样式', () => {
    expect(vuetify).toContain('@/styles/mdi-subset.css')
    expect(vuetify).not.toContain('@mdi/font/css/materialdesignicons.css')
  })

  it('子集 CSS 内联 woff2，不引用外部字体文件', () => {
    expect(css).toMatch(
      /@font-face\s*\{[^}]*src:\s*url\("data:font\/woff2;base64,[A-Za-z0-9+/=]+"\)/,
    )
    expect(css).not.toMatch(/url\(["']?\.\.\/fonts/)
    expect(css).toContain('.mdi:before')
  })

  it('子集字体确实被裁剪（防止误用完整字体重新生成）', () => {
    const base64 = css.match(/data:font\/woff2;base64,([A-Za-z0-9+/=]+)/)?.[1] ?? ''
    // 完整 MDI woff2 约 403 KB；子集应远小于 60 KB
    expect(Buffer.from(base64, 'base64').length).toBeLessThan(60 * 1024)
  })

  it('源码与 Vuetify 默认图标引用的每个 mdi-xxx 都有子集规则（新增图标未重新生成会失败）', () => {
    const files = [...walk(resolve(WEB_ROOT, 'src')), resolve(WEB_ROOT, 'index.html')]
    const used = new Set()
    for (const file of files) {
      const text = stripComments(readFileSync(file, 'utf8'))
      for (const token of text.match(/(?<![\w/-])mdi-[a-z0-9]+(?:-[a-z0-9]+)*(?![\w.-])/g) ?? []) {
        if (/^mdi-x+$/.test(token)) continue // 文档占位写法
        used.add(token.slice(4))
      }
    }
    // Vuetify 组件默认图标（v-select 箭头、v-checkbox 勾等）
    const vuetifyMdi = readFileSync(
      resolve(WEB_ROOT, '../../node_modules/vuetify/lib/iconsets/mdi.js'),
      'utf8',
    )
    for (const token of vuetifyMdi.match(/'(mdi-[a-z0-9]+(?:-[a-z0-9]+)*)'/g) ?? []) {
      used.add(token.slice(5, -1))
    }

    const missing = [...used].filter((name) => !css.includes(`.mdi-${name}::before`)).sort()
    expect(missing).toEqual([])
  })
})
