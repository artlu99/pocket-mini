#!/usr/bin/env python3
"""Draw the Pocket Mini icons into static/icons/. The PNGs are committed, so this only runs when the design changes.

    python3 scripts/icons.py        (needs Pillow: pip install pillow)

The mark is a prompt, `>_`, on the app's dark background. The maskable icon keeps the mark inside
the central circle that Android may crop to.
"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "static" / "icons"
BACKGROUND = (29, 35, 42)  # the page's background color
PROMPT = (245, 246, 247)
CURSOR = (129, 225, 219)
SUPERSAMPLE = 4


def mark(size: int, scale: float, maskable: bool) -> Image.Image:
    """A `size` x `size` icon; the glyph occupies `scale` of it."""
    px = size * SUPERSAMPLE
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if maskable:
        d.rectangle([0, 0, px, px], fill=BACKGROUND)
    else:
        d.rounded_rectangle([0, 0, px - 1, px - 1], radius=px * 0.22, fill=BACKGROUND)

    unit = px / 100 * scale
    ox = px / 2 - unit * 50  # center the 100-unit glyph box
    oy = px / 2 - unit * 50
    width = round(unit * 11)

    def stroke(points, color):
        d.line([(ox + x * unit, oy + y * unit) for x, y in points], fill=color, width=width, joint="curve")
        for x, y in (points[0], points[-1]):  # round caps
            r = width / 2
            d.ellipse([ox + x * unit - r, oy + y * unit - r, ox + x * unit + r, oy + y * unit + r], fill=color)

    stroke([(28, 30), (52, 50), (28, 70)], PROMPT)  # >
    stroke([(58, 71), (80, 71)], CURSOR)  # _
    return img.resize((size, size), Image.LANCZOS)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (96, 180, 192, 512):
        name = "apple-touch-icon" if size == 180 else f"icon-{size}"
        mark(size, 1.0, maskable=False).save(OUT / f"{name}.png", optimize=True)
    # Android may crop a maskable icon to a circle of diameter 80%: the mark gets 72% of the canvas.
    mark(512, 0.72, maskable=True).save(OUT / "icon-maskable-512.png", optimize=True)
    for path in sorted(OUT.glob("*.png")):
        print(f"{path.relative_to(OUT.parent.parent)}  {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
