#!/usr/bin/env python3
"""Generates the app icon, reproducibly (python3 stdlib + macOS `sips` and `iconutil`).

    python3 scripts/make-icon.py

Writes assets/icon-1024.png and crates/chipper-app/resources/mac/"Shiper Browser.icns".
cef's bundle tool copies that .icns into the .app's Resources and sets CFBundleIconFile
(it looks for "<executable name>.icns", and the executable is named "Shiper Browser").

Design: rounded square in the accent green #1f6b3a, white shield, green "S" inside it.
No violet. Pure-python rasteriser: adaptive 4x4 supersampling on edge pixels.
"""
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

SIZE = 1024
GREEN = (0x1F, 0x6B, 0x3A)
WHITE = (0xFF, 0xFF, 0xFF)
CX = 512.0

# macOS icon grid: the squircle fills 824 of the 1024 px.
HALF, CORNER = 412.0, 185.0
SH_TOP, SH_SHOULDER, SH_BOTTOM, SH_HALF = 232.0, 500.0, 800.0, 232.0
S_R, S_W, S_CY = 84.0, 70.0, 490.0  # arc radius, stroke width, vertical centre


def in_square(x, y):
    dx, dy = abs(x - 512) - (HALF - CORNER), abs(y - 512) - (HALF - CORNER)
    if dx <= 0 or dy <= 0:
        return abs(x - 512) <= HALF and abs(y - 512) <= HALF
    return dx * dx + dy * dy <= CORNER * CORNER


def in_shield(x, y):
    if y < SH_TOP or y > SH_BOTTOM:
        return False
    dx = abs(x - CX)
    # slightly arched top edge
    if y < SH_TOP + 30 * (dx / SH_HALF) ** 2:
        return False
    if y <= SH_SHOULDER:
        return dx <= SH_HALF
    t = (y - SH_SHOULDER) / (SH_BOTTOM - SH_SHOULDER)
    return dx <= SH_HALF * (1 - t) ** 0.72


def in_s(x, y):
    hw = S_W / 2
    c1 = (CX, S_CY - S_R)  # top bowl
    c2 = (CX, S_CY + S_R)  # bottom bowl
    # top arc: every angle except (-30deg, 90deg) (y down, so -30deg is up-right)
    d = math.hypot(x - c1[0], y - c1[1])
    a = math.degrees(math.atan2(y - c1[1], x - c1[0]))
    if abs(d - S_R) <= hw and not (-30 < a < 90):
        return True
    # bottom arc: angles from -90deg round to 150deg
    d = math.hypot(x - c2[0], y - c2[1])
    a = math.degrees(math.atan2(y - c2[1], x - c2[0]))
    if abs(d - S_R) <= hw and -90 <= a <= 150:
        return True
    # round caps
    for c, ang in ((c1, -30), (c2, 150)):
        ex = c[0] + S_R * math.cos(math.radians(ang))
        ey = c[1] + S_R * math.sin(math.radians(ang))
        if math.hypot(x - ex, y - ey) <= hw:
            return True
    return False


def layers(x, y):
    """Layer index at a point: 0 transparent, 1 green square, 2 white shield, 3 green S."""
    if not in_square(x, y):
        return 0
    if in_shield(x, y):
        return 3 if in_s(x, y) else 2
    return 1


COLORS = {0: None, 1: GREEN, 2: WHITE, 3: GREEN}


def pixel(px, py):
    corners = {layers(px + dx, py + dy) for dx in (0, 1) for dy in (0, 1)}
    if len(corners) == 1 and layers(px + 0.5, py + 0.5) in corners:
        k = corners.pop()
        c = COLORS[k]
        return (*c, 255) if c else (0, 0, 0, 0)
    n, acc, alpha = 4, [0.0, 0.0, 0.0], 0
    for i in range(n):
        for j in range(n):
            k = layers(px + (i + 0.5) / n, py + (j + 0.5) / n)
            c = COLORS[k]
            if c:
                alpha += 1
                for m in range(3):
                    acc[m] += c[m]
    if alpha == 0:
        return (0, 0, 0, 0)
    return (*(round(v / alpha) for v in acc), round(255 * alpha / (n * n)))


def png_bytes(rows):
    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes(v for p in row for v in p) for row in rows)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    png = os.path.join(root, "assets", "icon-1024.png")
    icns = os.path.join(root, "crates", "chipper-app", "resources", "mac", "Shiper Browser.icns")
    os.makedirs(os.path.dirname(png), exist_ok=True)
    rows = [[pixel(x, y) for x in range(SIZE)] for y in range(SIZE)]
    with open(png, "wb") as f:
        f.write(png_bytes(rows))
    with tempfile.TemporaryDirectory() as tmp:
        iconset = os.path.join(tmp, "Shiper.iconset")
        os.makedirs(iconset)
        for base in (16, 32, 128, 256, 512):
            for scale in (1, 2):
                name = f"icon_{base}x{base}" + ("@2x" if scale == 2 else "") + ".png"
                px = str(base * scale)
                subprocess.run(
                    ["sips", "-z", px, px, png, "--out", os.path.join(iconset, name)],
                    check=True, stdout=subprocess.DEVNULL,
                )
        subprocess.run(["iconutil", "-c", "icns", iconset, "-o", icns], check=True)
    print("wrote", png, "and", icns)


if __name__ == "__main__":
    sys.exit(main())
