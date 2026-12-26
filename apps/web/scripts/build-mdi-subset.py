#!/usr/bin/env python3
"""
生成 MDI 图标子集字体（apps/web/src/styles/mdi-subset.css）。

背景：`@mdi/font` 的完整 webfont 约 395 KB（7000+ 图标），而本项目实际只用到其中几百个。
全量引入会拖慢首屏（最大单个资源）、触发字体替换导致的 CLS，字体未到的「block 期」还会让图标显示成方框。

做法：
  1. 扫描 apps/web/src 里所有 `mdi-xxx` 引用 + Vuetify 内置 mdi 图标集别名指向的图标；
  2. 从 @mdi/font 的 scss 变量表取码点，用 fontTools 把 woff2 裁剪到只含这些字形；
  3. 把子集字体以 base64 内联进 CSS（无额外请求、无 FOUT/CLS），并只保留用到的 `.mdi-xxx::before` 规则；
  4. 输出 apps/web/src/styles/mdi-subset.css（已由 .prettierignore 排除，不手改）。

依赖（仅重新生成时需要）：pip install fonttools brotli
用法（在仓库根目录）：python apps/web/scripts/build-mdi-subset.py

新增图标后：`pnpm --filter @classworks/web run test` 里的 mdiSubset 守卫会失败并列出缺失的图标，
重新执行本脚本即可。
"""

import base64
import io
import re
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

WEB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = WEB_ROOT.parent.parent
SRC_ROOT = WEB_ROOT / "src"
OUT_CSS = SRC_ROOT / "styles" / "mdi-subset.css"

SOURCE_SUFFIXES = {".js", ".mjs", ".vue", ".html"}
SKIP_DIRS = {"dist", "node_modules", "docs", "__tests__"}
ICON_TOKEN = re.compile(r"(?<![\w/-])mdi-[a-z0-9]+(?:-[a-z0-9]+)*(?![\w.-])")
PLACEHOLDER = re.compile(r"^mdi-x+$")  # 文档/注释里的占位写法，如 "mdi-xxx"


def find_package(name: str) -> Path:
    for base in (REPO_ROOT, WEB_ROOT):
        candidate = base / "node_modules" / name
        if candidate.is_dir():
            return candidate
    raise SystemExit(f"找不到依赖包 {name}，请先在仓库根目录执行 pnpm install")


def iter_source_files():
    for path in SRC_ROOT.rglob("*"):
        if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
            continue
        if any(part in SKIP_DIRS or part.startswith(".") for part in path.parts):
            continue
        if path.name.endswith(".test.js") or path == OUT_CSS:
            continue
        yield path
    index_html = WEB_ROOT / "index.html"
    if index_html.is_file():
        yield index_html


COMMENT_BLOCK = re.compile(r"/\*[\s\S]*?\*/|<!--[\s\S]*?-->")
COMMENT_LINE = re.compile(r"(^|[^:])//[^\n]*", re.MULTILINE)


def strip_comments(source: str) -> str:
    source = COMMENT_BLOCK.sub("", source)
    return COMMENT_LINE.sub(r"\1", source)


def collect_used_icons() -> set[str]:
    used: set[str] = set()
    for path in iter_source_files():
        text = strip_comments(path.read_text(encoding="utf-8"))
        used.update(ICON_TOKEN.findall(text))

    # Vuetify 组件默认会用到其内置 mdi 图标集别名（如 v-select 的箭头、v-checkbox 的勾）
    vuetify_mdi = find_package("vuetify") / "lib" / "iconsets" / "mdi.js"
    alias_values = re.findall(r"'(mdi-[a-z0-9]+(?:-[a-z0-9]+)*)'", vuetify_mdi.read_text(encoding="utf-8"))
    used.update(alias_values)

    return {name.removeprefix("mdi-") for name in used if not PLACEHOLDER.match(name)}


def load_codepoints() -> dict[str, int]:
    variables = find_package("@mdi/font") / "scss" / "_variables.scss"
    text = variables.read_text(encoding="utf-8")
    return {name: int(code, 16) for name, code in re.findall(r'"([a-z0-9-]+)":\s*([0-9A-Fa-f]+)', text)}


def build_subset_font(unicodes: list[int]) -> bytes:
    source = find_package("@mdi/font") / "fonts" / "materialdesignicons-webfont.woff2"
    font = TTFont(str(source), recalcBBoxes=True, recalcTimestamp=False)
    options = subset.Options()
    options.flavor = "woff2"
    options.hinting = False
    options.desubroutinize = True
    subsetter = subset.Subsetter(options=options)
    subsetter.populate(unicodes=unicodes)
    subsetter.subset(font)
    buffer = io.BytesIO()
    font.flavor = "woff2"
    font.save(buffer)
    return buffer.getvalue()


def main() -> None:
    codepoints = load_codepoints()
    used = collect_used_icons()

    missing = sorted(name for name in used if name not in codepoints)
    if missing:
        sys.stderr.write("@mdi/font 中不存在以下图标（拼写错误或版本不含）：\n")
        sys.stderr.write("\n".join(f"  - mdi-{name}" for name in missing) + "\n")
        raise SystemExit(1)

    names = sorted(used)
    font_bytes = build_subset_font([codepoints[name] for name in names])
    encoded = base64.b64encode(font_bytes).decode("ascii")

    lines = [
        "/*",
        " * 自动生成，请勿手改。重新生成：python apps/web/scripts/build-mdi-subset.py",
        f" * 用途：只包含源码与 Vuetify 默认图标实际引用的 {len(names)} 个 MDI 图标（完整字体 {len(codepoints)} 个）。",
        f" * 子集 woff2 大小：{len(font_bytes)} 字节（原始约 403 KB），内联为 base64 以避免额外请求与字体替换造成的 CLS。",
        " */",
        "@font-face {",
        '  font-family: "Material Design Icons";',
        f'  src: url("data:font/woff2;base64,{encoded}") format("woff2");',
        "  font-weight: normal;",
        "  font-style: normal;",
        "  font-display: block;",
        "}",
        "",
        ".mdi:before,",
        ".mdi-set {",
        "  display: inline-block;",
        '  font: normal normal normal 24px/1 "Material Design Icons";',
        "  font-size: inherit;",
        "  text-rendering: auto;",
        "  line-height: inherit;",
        "  -webkit-font-smoothing: antialiased;",
        "  -moz-osx-font-smoothing: grayscale;",
        "}",
        "",
    ]
    for name in names:
        lines.append(f'.mdi-{name}::before {{')
        lines.append(f'  content: "\\{codepoints[name]:X}";')
        lines.append("}")
        lines.append("")

    OUT_CSS.parent.mkdir(parents=True, exist_ok=True)
    OUT_CSS.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    print(f"已生成 {OUT_CSS.relative_to(REPO_ROOT)}：{len(names)} 个图标，子集字体 {len(font_bytes)} 字节")


if __name__ == "__main__":
    main()