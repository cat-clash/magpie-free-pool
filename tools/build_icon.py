# -*- coding: utf-8 -*-
"""build_icon.py — 插件图标：用 **kilo 官网** 的 favicon 做单品牌标（0.6.2 起）。

为什么单品牌：卡上是一个 provider（`free-pool`），但四个源里 kilo 是主源——页面上
暴露的模型绝大多数来自它（kilo 19 个免费模型 / llm7 1 个 / pollinations 1 个，
ovh 默认关）。四个 logo 拼成 2×2 在 24px 的行高里只是四色碎块，不如一个清晰的品牌标。

素材：https://kilo.ai/favicon/android-chrome-512x512.png?v=3
       官方图是「深色描边 + 半透明字形」，这里取 alpha、裁掉外圈描边、拉满成实心
       #231F20 字形（= 用户给的参考图那种深字浅底），铺在白底圆角板上。

产物：
    assets/free-pool.png        512×512（仓库里的源图）
    assets/free-pool-128.png    128×128（塞进 package.json / icon.mjs 的 data URI）
    assets/free-pool-48.png      48×48 （小尺寸自查用）

用法：python tools/build_icon.py
"""
import base64
import sys
from pathlib import Path

from PIL import Image, ImageDraw

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = Path(__file__).resolve().parent.parent
ASSETS = HERE / "assets"
SOURCE = ASSETS / "kilo-512.png"          # https://kilo.ai/favicon/android-chrome-512x512.png?v=3

CANVAS = 512
CANVAS_RADIUS = 108
PLATE = (255, 255, 255, 255)
PLATE_EDGE = (226, 224, 219, 255)
INK = (35, 31, 32, 255)                   # kilo 官方色 #231F20
GLYPH_RATIO = 0.70                        # 字形占画布比例（参考图约 0.7）
INSET = 0.13                              # 裁掉官方图外圈那层描边的比例


def square(img):
    w, h = img.size
    side = min(w, h)
    return img.crop(((w - side) // 2, (h - side) // 2, (w - side) // 2 + side, (h - side) // 2 + side))


def kilo_glyph(box):
    """官网图 → 实心深灰字形（透明底）。

    官方 PNG 的字形 alpha 本身是半透明的（营销图缩放留下的软边），直接填色是一片灰糊；
    再叠外圈那层深色描边，所以先裁 13% 边距，再把 alpha 拉满。
    """
    img = Image.open(SOURCE).convert("RGBA")
    w, h = img.size
    dx, dy = round(w * INSET), round(h * INSET)
    img = img.crop((dx, dy, w - dx, h - dy))
    a = square(img.split()[3]).resize((box, box), Image.LANCZOS)
    a = a.point(lambda v: 0 if v < 40 else min(255, int(v * 2.4)))
    out = Image.new("RGBA", (box, box), INK[:3] + (0,))
    out.putalpha(a)
    return out


def build(canvas=CANVAS):
    scale = canvas / CANVAS
    sheet = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    ImageDraw.Draw(sheet).rounded_rectangle(
        (0, 0, canvas - 1, canvas - 1), radius=round(CANVAS_RADIUS * scale), fill=PLATE,
        outline=PLATE_EDGE, width=max(1, round(3 * scale)),
    )
    box = round(canvas * GLYPH_RATIO)
    sheet.alpha_composite(kilo_glyph(box), ((canvas - box) // 2, (canvas - box) // 2))
    return sheet


def main():
    if not SOURCE.exists():
        print(f"!! 缺素材 {SOURCE}")
        print("   curl.exe -sSL -o assets/kilo-512.png 'https://kilo.ai/favicon/android-chrome-512x512.png?v=3'")
        return 2

    icon = build()
    big = ASSETS / "free-pool.png"
    icon.save(big, format="PNG", optimize=True)

    small = ASSETS / "free-pool-128.png"
    icon.resize((128, 128), Image.LANCZOS).save(small, format="PNG", optimize=True)

    prev = ASSETS / "free-pool-48.png"
    icon.resize((48, 48), Image.LANCZOS).save(prev, format="PNG", optimize=True)

    for f in (big, small, prev):
        print(f"{f.name:22} {f.stat().st_size:>7} B")

    b64 = base64.b64encode(small.read_bytes()).decode()
    uri = f"data:image/png;base64,{b64}"
    print(f"data URI 长度         {len(uri)} 字符")

    # 1) icon.mjs：给 index.mjs 用（auth.icon / 供应商图标）
    mod = HERE / "icon.mjs"
    mod.write_text(
        "// 由 tools/build_icon.py 生成，请勿手改。\n"
        "// 单品牌：kilo（主源）官网 favicon —— https://kilo.ai/favicon/android-chrome-512x512.png\n"
        f"export const ICON = '{uri}'\n",
        encoding="utf-8",
        newline="\n",
    )
    print(f"icon.mjs               {mod.stat().st_size:>7} B")

    # 2) package.json 的 magpie.icon：只替换那一个字符串，别动别的格式
    pkg = HERE / "package.json"
    raw = pkg.read_text(encoding="utf-8")
    marker = '"icon": "'
    i = raw.find(marker)
    if i < 0:
        print("!! package.json 里找不到 magpie.icon，未改")
        return 0
    j = raw.find('"', i + len(marker))
    pkg.write_text(raw[: i + len(marker)] + uri + raw[j:], encoding="utf-8", newline="")
    print("package.json 已更新 magpie.icon")
    return 0


if __name__ == "__main__":
    sys.exit(main())
