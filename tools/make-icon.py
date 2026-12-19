#!/usr/bin/env python3
"""
Genera l'icona di EqualizerAPO Manager.

Disegna un quadrato arrotondato scuro con venatura viola e cinque barre
di equalizzazione, poi esporta un .ico multi-risoluzione (256..16 px) e
un'anteprima 256 px. Tutto in Pillow, senza file esterni.

Uso:  python tools\\make-icon.py
"""

from __future__ import annotations

import os

from PIL import Image, ImageDraw, ImageFilter

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(BASE_DIR, "assets")
ICO_PATH = os.path.join(ASSETS, "equalizerapo.ico")
PREVIEW_PATH = os.path.join(ASSETS, "icon-256.png")

MASTER = 1024          # lato del master su cui disegnare
SIZES = [256, 128, 64, 48, 32, 24, 16]

# Palette (coerente con style.css)
TOP = (22, 21, 34)
BOTTOM = (45, 33, 74)
BORDER = (128, 104, 214)
BAR_TOP = (220, 210, 255)
BAR_BOTTOM = (124, 92, 255)
GLOW = (139, 92, 246)


def lerp(a: int, b: int, t: float) -> int:
    return round(a + (b - a) * t)


def vertical_gradient(w: int, h: int, top: tuple[int, int, int], bottom: tuple[int, int, int]) -> Image.Image:
    img = Image.new("RGB", (w, h))
    px = img.load()
    for y in range(h):
        t = y / max(1, h - 1)
        color = (lerp(top[0], bottom[0], t), lerp(top[1], bottom[1], t), lerp(top[2], bottom[2], t))
        for x in range(w):
            px[x, y] = color
    return img


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def build_master() -> Image.Image:
    n = MASTER
    radius = round(n * 0.225)

    # --- piastrella con gradiente e bordo interno ---
    tile = vertical_gradient(n, n, TOP, BOTTOM).convert("RGBA")
    mask = rounded_mask(n, radius)

    # bordo interno luminoso
    border = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    bd = ImageDraw.Draw(border)
    inset = round(n * 0.018)
    bd.rounded_rectangle(
        (inset, inset, n - 1 - inset, n - 1 - inset),
        radius=round(radius * 0.86),
        outline=BORDER + (110,),
        width=max(2, round(n * 0.012)),
    )
    tile = Image.alpha_composite(tile, border)

    # --- bagliore viola centrale, ritagliato dalla piastrella ---
    glow = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    cx, cy = n // 2, round(n * 0.54)
    gd.ellipse(
        (cx - n * 0.30, cy - n * 0.26, cx + n * 0.30, cy + n * 0.26),
        fill=GLOW + (120,),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(n * 0.10))
    tile = Image.alpha_composite(tile, glow)

    # --- barre di equalizzazione ---
    bar_w = round(n * 0.088)
    gap = round(n * 0.040)
    count = 5
    total_w = count * bar_w + (count - 1) * gap
    x0 = (n - total_w) // 2
    base_y = round(n * 0.745)
    max_h = round(n * 0.50)
    heights = [0.42, 0.72, 1.00, 0.66, 0.40]

    bars_mask = Image.new("L", (n, n), 0)
    bd2 = ImageDraw.Draw(bars_mask)
    for i, frac in enumerate(heights):
        bx = x0 + i * (bar_w + gap)
        bh = round(max_h * frac)
        by = base_y - bh
        bd2.rounded_rectangle((bx, by, bx + bar_w, by + bh), radius=bar_w // 2, fill=255)

    # bagliore morbido dietro le barre
    bar_glow = bars_mask.filter(ImageFilter.GaussianBlur(n * 0.032))
    glow_layer = Image.new("RGBA", (n, n), GLOW + (0,))
    glow_layer.putalpha(bar_glow.point(lambda v: min(255, int(v * 0.75))))
    tile = Image.alpha_composite(tile, glow_layer)

    # gradiente delle barre, dal lavanda in alto al viola acceso in basso
    bar_fill = vertical_gradient(n, n, BAR_TOP, BAR_BOTTOM).convert("RGBA")
    bar_fill.putalpha(bars_mask)
    tile = Image.alpha_composite(tile, bar_fill)

    # riflesso chiaro sulla punta della barra centrale
    highlight = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    hd = ImageDraw.Draw(highlight)
    mid_x = x0 + 2 * (bar_w + gap)
    mid_top = base_y - max_h
    hd.ellipse(
        (mid_x + bar_w * 0.22, mid_top + bar_w * 0.18, mid_x + bar_w * 0.78, mid_top + bar_w * 0.74),
        fill=(255, 255, 255, 150),
    )
    highlight = highlight.filter(ImageFilter.GaussianBlur(bar_w * 0.10))
    tile = Image.alpha_composite(tile, highlight)

    # ritaglia tutto alla sagoma arrotondata
    out = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    out.paste(tile, (0, 0), mask)
    return out


def main() -> None:
    os.makedirs(ASSETS, exist_ok=True)
    master = build_master()

    preview = master.resize((256, 256), Image.Resampling.LANCZOS)
    preview.save(PREVIEW_PATH, "PNG")

    master.save(
        ICO_PATH,
        format="ICO",
        sizes=[(s, s) for s in SIZES if s <= 256],
    )
    print(f"Creati:\n  {ICO_PATH}\n  {PREVIEW_PATH}")


if __name__ == "__main__":
    main()
