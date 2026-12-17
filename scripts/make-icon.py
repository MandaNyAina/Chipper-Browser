#!/usr/bin/env python3
"""Generates the app icon and the derived logo files, reproducibly.

    python3 -I scripts/make-icon.py

Needs Pillow (python3 -m pip install Pillow) plus macOS `sips` and `iconutil`.

Inputs (the user's logo; originals kept pixel-for-pixel in the repo):
  crates/chipper-app/ui/img/logo-dark-bg.jpg       logo on the dark navy square (1024x1024)
  crates/chipper-app/ui/img/logo-transparent.png   same logo, transparent background

Outputs:
  assets/icon-1024.png
  crates/chipper-app/resources/mac/"Chipper Browser.icns"
  crates/chipper-app/ui/img/logo-mark.png          bird + shield only (no words), transparent

cef's bundle tool copies the .icns into the .app's Resources and sets CFBundleIconFile
(it looks for "<executable name>.icns", and the executable is named "Chipper Browser").

Icon: macOS template. 1024x1024 transparent canvas, the navy artwork scaled to 824x824
(100 px margin) and cut to a continuous rounded square (corner extent ~185 px, curvature
easing in like a superellipse, not a plain circular arc), with a soft drop shadow.
Sizes up to 64 px are cut from a tighter crop of the same artwork so the bird/shield stay
readable.
"""
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG = os.path.join(ROOT, "crates/chipper-app/ui/img")
SRC_JPG = os.path.join(IMG, "logo-dark-bg.jpg")
SRC_PNG = os.path.join(IMG, "logo-transparent.png")
MARK = os.path.join(IMG, "logo-mark.png")
ICON_PNG = os.path.join(ROOT, "assets/icon-1024.png")
ICNS = os.path.join(ROOT, "crates/chipper-app/resources/mac/Chipper Browser.icns")

CANVAS, ART = 1024, 824
SMALL_CROP = (150, 140, 874, 864)  # 724 px of the 1024 source (about 1.4x zoom)
CORNER = 185.0  # radius of the macOS template at 1024
SS = 4  # supersampling for the mask
# (name, pixel size) pairs of an .iconset
ICONSET = [
    ("icon_16x16", 16), ("icon_16x16@2x", 32), ("icon_32x32", 32), ("icon_32x32@2x", 64),
    ("icon_128x128", 128), ("icon_128x128@2x", 256), ("icon_256x256", 256),
    ("icon_256x256@2x", 512), ("icon_512x512", 512), ("icon_512x512@2x", 1024),
]


def squircle_mask(size, corner, n=4.0, steps=90):
    """Rounded square with superellipse corners (continuous curvature), supersampled."""
    big = size * SS
    ext = corner * 1.25 * SS  # corner zone: a bit wider than the circular radius
    pts = []
    # corner quarter (superellipse |x|^n + |y|^n = 1), traversed clockwise from top-left
    import math

    def quarter(cx, cy, sx, sy):
        for i in range(steps + 1):
            t = (math.pi / 2) * i / steps
            c, s = math.cos(t), math.sin(t)
            x = (c ** (2 / n)) * ext
            y = (s ** (2 / n)) * ext
            pts.append((cx + sx * x, cy + sy * y))

    # top-right, bottom-right, bottom-left, top-left; angle runs so the points are ordered
    quarter(big - ext, ext, 1, -1)
    pts_tr = pts[:]
    pts.clear()
    quarter(big - ext, big - ext, 1, 1)
    pts_br = pts[::-1]
    pts.clear()
    quarter(ext, big - ext, -1, 1)
    pts_bl = pts[:]
    pts.clear()
    quarter(ext, ext, -1, -1)
    pts_tl = pts[::-1]
    # Each quarter polyline goes from the edge-aligned end to the other; assemble in order.
    poly = pts_tr[::-1] + pts_br[::-1] + pts_bl[::-1] + pts_tl[::-1]
    m = Image.new("L", (big, big), 0)
    ImageDraw.Draw(m).polygon(poly, fill=255)
    return m.resize((size, size), Image.LANCZOS)


def build_icon(crop=None):
    """The 1024 icon. `crop` (box in the source) zooms the artwork, for the small sizes."""
    src = Image.open(SRC_JPG).convert("RGB")
    if crop:
        src = src.crop(crop)
    art = src.resize((ART, ART), Image.LANCZOS)
    mask = squircle_mask(ART, CORNER)
    tile = art.convert("RGBA")
    tile.putalpha(mask)

    off = (CANVAS - ART) // 2
    # soft shadow: the same silhouette, blurred, shifted down
    alpha = Image.new("L", (CANVAS, CANVAS), 0)
    alpha.paste(mask, (off, off + 10))
    alpha = alpha.filter(ImageFilter.GaussianBlur(14)).point(lambda v: int(v * 0.35))
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    canvas.putalpha(alpha)
    canvas.alpha_composite(tile, (off, off))
    return canvas


def build_mark():
    """Bird + shield from the transparent logo, tight crop, words removed."""
    im = Image.open(SRC_PNG).convert("RGBA")
    top = im.crop((0, 0, im.width, 672))  # the words start below y=690
    box = top.getchannel("A").point(lambda v: 255 if v > 8 else 0).getbbox()
    pad = 8
    box = (max(box[0] - pad, 0), max(box[1] - pad, 0),
           min(box[2] + pad, top.width), min(box[3] + pad, top.height))
    return top.crop(box)


def run(*cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)


def main():
    for p in (SRC_JPG, SRC_PNG):
        if not os.path.isfile(p):
            sys.exit(f"missing {p}")
    build_mark().save(MARK, optimize=True)
    icon = build_icon()
    # At 64 px and below the full logo is a few pixels wide: those sizes zoom in on the
    # bird, shield and words (still the same artwork, just a tighter crop).
    small = build_icon(SMALL_CROP)
    os.makedirs(os.path.dirname(ICON_PNG), exist_ok=True)
    icon.save(ICON_PNG, optimize=True)

    tmp = tempfile.mkdtemp()
    try:
        iconset = os.path.join(tmp, "Chipper.iconset")
        os.mkdir(iconset)
        small_png = os.path.join(tmp, "small-1024.png")
        small.save(small_png)
        for name, px in ICONSET:
            out = os.path.join(iconset, name + ".png")
            master = small_png if px <= 64 else ICON_PNG
            if px == CANVAS:
                shutil.copy(master, out)
            else:
                run("sips", "-z", str(px), str(px), master, "--out", out)
        run("iconutil", "-c", "icns", iconset, "-o", ICNS)
    finally:
        shutil.rmtree(tmp)
    print("wrote", ICON_PNG, ICNS, MARK)


if __name__ == "__main__":
    main()
