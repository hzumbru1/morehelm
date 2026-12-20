#!/usr/bin/env python3
"""Generate the Overseeker PWA icons (PNG) used by manifest.webmanifest.

Run from anywhere:

    python3 apps/web/scripts/generate-icons.py

Needs Pillow (PIL). The generated binaries live in ``apps/web/public/icons``
and are copied verbatim into ``apps/web/dist`` by Vite; they are committed so a
fresh checkout does not need Python to build the web app.

Design: a dark rounded tile with the accent-blue "overseer eye" (an outlined
almond with a solid iris and a highlight). The maskable variants use a
full-bleed background and keep the glyph inside the 80% safe zone, so Android
can crop the tile to a circle/squircle without clipping the eye.
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

# Keep these in sync with the manifest + CSS theme.
BG_TOP = (20, 27, 42)
BG_BOTTOM = (11, 14, 20)
ACCENT = (79, 140, 255)
ACCENT_DARK = (47, 111, 228)
INK = (230, 233, 239)

OUT_DIR = Path(__file__).resolve().parent.parent / "public" / "icons"
SUPERSAMPLE = 4


def vertical_gradient(size: int, top: tuple[int, int, int], bottom: tuple[int, int, int]) -> Image.Image:
    """A smooth top-to-bottom RGB gradient."""
    image = Image.new("RGB", (1, size))
    pixels = image.load()
    for y in range(size):
        t = y / max(1, size - 1)
        pixels[0, y] = (
            round(top[0] + (bottom[0] - top[0]) * t),
            round(top[1] + (bottom[1] - top[1]) * t),
            round(top[2] + (bottom[2] - top[2]) * t),
        )
    return image.resize((size, size), Image.Resampling.BILINEAR)


def rounded_mask(size: int, radius: int) -> Image.Image:
    """White rounded rectangle on black, used as an alpha mask."""
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def eye_glyph(draw: ImageDraw.ImageDraw, size: int, scale: float) -> None:
    """Draw the eye centered on a ``size`` canvas; ``scale`` is relative to 512."""
    cx = cy = size / 2
    unit = size / 512.0 * scale
    rx = 158 * unit
    ry = 98 * unit
    outline = max(2, round(26 * unit))

    # Almond outline (a flattened ellipse reads as an eye at every size).
    draw.ellipse(
        (cx - rx, cy - ry, cx + rx, cy + ry),
        outline=ACCENT,
        width=outline,
    )

    # Iris + pupil, then a small highlight so it looks awake rather than flat.
    iris = 62 * unit
    draw.ellipse((cx - iris, cy - iris, cx + iris, cy + iris), fill=ACCENT)
    draw.ellipse(
        (cx - 26 * unit, cy - 26 * unit, cx + 26 * unit, cy + 26 * unit),
        fill=BG_BOTTOM,
    )
    highlight = 14 * unit
    hx = cx - 24 * unit
    hy = cy - 24 * unit
    draw.ellipse((hx - highlight, hy - highlight, hx + highlight, hy + highlight), fill=INK)

    # Two short lashes suggest the "seeker" scanning gaze without clutter.
    lash = 18 * unit
    lash_width = max(1, round(12 * unit))
    offset_x = rx * math.cos(math.radians(30))
    offset_y = ry * math.sin(math.radians(30))
    draw.line(
        (cx - offset_x, cy - offset_y, cx - offset_x - lash, cy - offset_y - lash),
        fill=ACCENT,
        width=lash_width,
    )
    draw.line(
        (cx + offset_x, cy - offset_y, cx + offset_x + lash, cy - offset_y - lash),
        fill=ACCENT,
        width=lash_width,
    )


def make_icon(size: int, *, flavor: str = "tile") -> Image.Image:
    """Build one icon at ``size`` px (supersampled then downscaled).

    ``flavor``:
      * ``tile``     — rounded, transparent corners (manifest "any" icons);
      * ``square``   — full-bleed square (iOS masks apple-touch icons itself);
      * ``maskable`` — full-bleed square with the glyph in the safe zone.
    """
    big = size * SUPERSAMPLE
    gradient = vertical_gradient(big, BG_TOP, BG_BOTTOM).convert("RGBA")

    if flavor == "tile":
        image = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        image.paste(gradient, (0, 0), rounded_mask(big, round(big * 0.22)))
        glyph_scale = 0.78
    elif flavor == "square":
        # iOS applies its own rounded mask, so the artwork must be opaque.
        image = gradient
        glyph_scale = 0.78
    else:
        # Full-bleed background; keep the glyph inside the 80% maskable safe
        # zone (a circle of radius 40% around the center) so no mask clips it.
        image = gradient
        glyph_scale = 0.72

    draw = ImageDraw.Draw(image)

    # A faint inner border lifts the tile off dark browser chrome.
    if flavor == "tile":
        inset = round(big * 0.012)
        draw.rounded_rectangle(
            (inset, inset, big - inset - 1, big - inset - 1),
            radius=round(big * 0.21),
            outline=(44, 52, 66),
            width=max(1, round(big * 0.004)),
        )

    eye_glyph(draw, big, glyph_scale)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def favicon_svg() -> str:
    """A tiny SVG favicon matching the PNG tiles (crisp at any tab size)."""
    return """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="Overseeker">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#141b2a"/>
      <stop offset="1" stop-color="#0b0e14"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <rect x="6" y="6" width="500" height="500" rx="106" fill="none" stroke="#2c3442" stroke-width="3"/>
  <g fill="none" stroke="#4f8cff" stroke-width="26" stroke-linecap="round">
    <ellipse cx="256" cy="256" rx="158" ry="98"/>
    <line x1="130" y1="171" x2="115" y2="155"/>
    <line x1="382" y1="171" x2="397" y2="155"/>
  </g>
  <circle cx="256" cy="256" r="62" fill="#4f8cff"/>
  <circle cx="256" cy="256" r="26" fill="#0b0e14"/>
  <circle cx="232" cy="232" r="14" fill="#e6e9ef"/>
</svg>
"""


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    targets = [
        ("icon-192.png", 192, "tile"),
        ("icon-512.png", 512, "tile"),
        ("icon-192-maskable.png", 192, "maskable"),
        ("icon-512-maskable.png", 512, "maskable"),
        # iOS ignores the manifest icons and uses this one for the home screen.
        ("apple-touch-icon-180.png", 180, "square"),
    ]
    for name, size, flavor in targets:
        icon = make_icon(size, flavor=flavor)
        path = OUT_DIR / name
        icon.save(path, "PNG", optimize=True)
        print(f"wrote {path.relative_to(OUT_DIR.parent.parent)} ({size}x{size}, {flavor})")

    favicon = OUT_DIR.parent / "favicon.svg"
    favicon.write_text(favicon_svg(), encoding="utf-8")
    print(f"wrote {favicon.relative_to(OUT_DIR.parent.parent)}")


if __name__ == "__main__":
    main()
