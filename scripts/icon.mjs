// The app's icon: assets/icon-1024.png turned into the .icns macOS wants. Built when needed, so
// the PNG stays the only source.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `name`: which picture of `assets/`. */
export function buildIcns(target, name = "icon-1024.png") {
  const source = join(import.meta.dirname, "..", "assets", name);
  const work = mkdtempSync(join(tmpdir(), "chipper-icon-"));
  const iconset = join(work, "icon.iconset");
  mkdirSync(iconset);
  try {
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = String(size * scale);
        const file = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
        execFileSync("sips", ["-z", pixels, pixels, source, "--out", join(iconset, file)], { stdio: "ignore" });
      }
    }
    execFileSync("iconutil", ["-c", "icns", iconset, "-o", target]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
