// The app's icon: assets/icon-1024.png turned into the .icns macOS wants. Built when needed, so
// the PNG stays the only source. Windows's assets/icon.ico is committed, as only a Mac can make it here:
// `node scripts/icon.mjs` writes it again.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** An .ico holds plain PNG files, of at most 256 pixels, after a table of them. */
export function buildIco(target, name = "icon-1024.png") {
  const work = mkdtempSync(join(tmpdir(), "chipper-icon-"));
  try {
    const images = [16, 32, 48, 256].map((size) => {
      const file = join(work, `${size}.png`);
      execFileSync("sips", ["-z", String(size), String(size), join(import.meta.dirname, "..", "assets", name), "--out", file], { stdio: "ignore" });
      return { size, data: readFileSync(file) };
    });
    const table = Buffer.alloc(6 + 16 * images.length);
    table.writeUInt16LE(1, 2);
    table.writeUInt16LE(images.length, 4);
    let offset = table.length;
    images.forEach(({ size, data }, index) => {
      const at = 6 + 16 * index;
      table.writeUInt8(size % 256, at); // 0 stands for 256.
      table.writeUInt8(size % 256, at + 1);
      table.writeUInt16LE(1, at + 4);
      table.writeUInt16LE(32, at + 6);
      table.writeUInt32LE(data.length, at + 8);
      table.writeUInt32LE(offset, at + 12);
      offset += data.length;
    });
    writeFileSync(target, Buffer.concat([table, ...images.map(({ data }) => data)]));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  buildIco(join(import.meta.dirname, "..", "assets", "icon.ico"));
}
