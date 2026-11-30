# -*- coding: utf-8 -*-
"""build_icon.py — 用四个匿名端点**官网**的 favicon 拼出插件图标（一张卡 = 一个池）。

为什么要拼：0.6.0 起插件只有一个 provider `free-pool`，卡上的图标得说明"这一张卡里
装着四个源"。图标素材全部来自各自官网（不是 simpleicons 那类第三方通用 logo）：

    kilo-free         https://kilo.ai/favicon/android-chrome-512x512.png?v=3   512×512
    llm7-free         https://llm7.io/favicons/web-app-manifest-512x512.png   512×512
    pollinations-free https://pollinations.ai/icon-512.png                    512×512
    ovh-free          https://www.ovhcloud.com/icon.svg（官网只给 SVG，用 180px PNG 落位）

统一手法（否则四个 logo 底色各异，拼起来是杂色块）：
  · 白底圆角底板 + 1px 描边，任何主题下都读得出
  · kilo 的官方图是「深色块 + 字形镂空」，取 alpha 当字形、填深灰，落成深字形白底
  · pollinations 的官方黄在白底上偏淡，统一压 15% 亮度换对比（形状不变）
  · ovh 官方就是不透明蓝底方块，原样当一枚蓝 chip
  · llm7 官方是透明底蓝色标，原样落位

产物：
    assets/free-pool.png        512×512（仓库里的源图）
    assets/free-pool-128.png    128×128（塞进 package.json / icon.mjs 的 data URI）

用法：python tools/build_icon.py
"""
import base64
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = Path(__file__).resolve().parent.parent
ASSETS = HERE / "assets"

CANVAS = 512
MARGIN = 22
GUTTER = 18
TILE = (CANVAS - 2 * MARGIN - GUTTER) // 2      # 225
CANVAS_RADIUS = 108
PLATE = (255, 255, 255, 255)
PLATE_EDGE = (226, 224, 219, 255)
INK = (35, 31, 32, 255)                          # kilo 官方色 #231F20


def square(img):
    w, h = img.size
    side = min(w, h)
    return img.crop(((w - side) // 2, (h - side) // 2, (w - side) // 2 + side, (h - side) // 2 + side))


def fit(img, box):
    return square(img).resize((box, box), Image.LANCZOS)


def glyph_from_alpha(img, color, box, inset=0.13):
    """官方图是「深色描边 + 字形」，alpha 里两者都在。先裁掉外圈描边，只留字形。

    官方 PNG 的字形 alpha 本身是半透明的（营销图缩放留下的软边），直接填色会得到
    一片灰糊 —— 先把 alpha 拉满成一个实心字形。
    """
    img = img.convert("RGBA")
    w, h = img.size
    dx, dy = round(w * inset), round(h * inset)
    img = img.crop((dx, dy, w - dx, h - dy))
    a = square(img.split()[3])
    a = a.resize((box, box), Image.LANCZOS)
    a = a.point(lambda v: 0 if v < 40 else min(255, int(v * 2.4)))
    out = Image.new("RGBA", (box, box), color[:3] + (0,))
    out.putalpha(a)
    return out


def brightness(img, factor):
    out = img.copy()
    r, g, b, a = out.split()
    r = r.point(lambda v: int(v * factor))
    g = g.point(lambda v: int(v * factor))
    b = b.point(lambda v: int(v * factor))
    return Image.merge("RGBA", (r, g, b, a))


def rounded_plate(canvas=CANVAS):
    plate = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    d = ImageDraw.Draw(plate)
    d.rounded_rectangle((0, 0, canvas - 1, canvas - 1), radius=CANVAS_RADIUS, fill=PLATE,
                        outline=PLATE_EDGE, width=3)
    return plate


def build(canvas=CANVAS):
    scale = canvas / CANVAS
    margin = round(MARGIN * scale)
    gutter = round(GUTTER * scale)
    cell = (canvas - 2 * margin - gutter) // 2

    sheet = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    sheet.alpha_composite(rounded_plate(canvas))

    def put(img, col, row):
        x = margin + col * (cell + gutter)
        y = margin + row * (cell + gutter)
        box = img.size[0]
        sheet.alpha_composite(img, (x + (cell - box) // 2, y + (cell - box) // 2))

    # 左上：kilo（官方深色块 + 镂空字形 → 深灰字形）
    kilo = ASSETS / "kilo-512.png"
    if kilo.exists():
        put(glyph_from_alpha(Image.open(kilo), INK, round(cell * 0.80)), 0, 0)

    # 右上：llm7（透明底蓝色标，原样）
    llm7 = ASSETS / "llm7-512.png"
    if llm7.exists():
        put(fit(Image.open(llm7).convert("RGBA"), round(cell * 0.82)), 1, 0)

    # 左下：pollinations（官方黄压 15% 提对比）
    pol = ASSETS / "pollinations-512.png"
    if pol.exists():
        put(brightness(fit(Image.open(pol).convert("RGBA"), round(cell * 0.76)), 0.72), 0, 1)

    # 右下：ovh（官方不透明蓝底方块 → 圆角 chip）
    ovh = ASSETS / "ovh-180.png"
    if ovh.exists():
        chip = round(cell * 0.64)
        img = fit(Image.open(ovh).convert("RGBA"), chip)
        mask = Image.new("L", (chip, chip), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, chip - 1, chip - 1), radius=round(chip * 0.22), fill=255)
        cut = Image.new("RGBA", (chip, chip), (0, 0, 0, 0))
        cut.paste(img, (0, 0), mask)
        put(cut, 1, 1)

    return sheet


def main():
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
        "// 素材来自四个源的官网 favicon：kilo.ai / llm7.io / pollinations.ai / ovhcloud.com\n"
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
    print(f"package.json 已更新 magpie.icon")
    return 0


if __name__ == "__main__":
    sys.exit(main())
