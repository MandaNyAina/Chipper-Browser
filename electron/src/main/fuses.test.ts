import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FuseV1Options } from "@electron/fuses";
import { WANTED_FUSES, fuseConfig, wrongFuses } from "../../scripts/fuses.mjs";

const ENABLE = 49;
const DISABLE = 48;

describe("packaged-app fuses", () => {
  it("turns off RunAsNode, NODE_OPTIONS and --inspect, and turns on asar integrity and asar-only loading", () => {
    expect(WANTED_FUSES[FuseV1Options.RunAsNode]).toBe(false);
    expect(WANTED_FUSES[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(false);
    expect(WANTED_FUSES[FuseV1Options.EnableNodeCliInspectArguments]).toBe(false);
    expect(WANTED_FUSES[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(true);
    expect(WANTED_FUSES[FuseV1Options.OnlyLoadAppFromAsar]).toBe(true);
    expect(fuseConfig()).toMatchObject({ [FuseV1Options.RunAsNode]: false });
  });

  it("names a binary whose fuses are still Electron's defaults", () => {
    const stock = {
      [FuseV1Options.RunAsNode]: ENABLE,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: ENABLE,
      [FuseV1Options.EnableNodeCliInspectArguments]: ENABLE,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: DISABLE,
      [FuseV1Options.OnlyLoadAppFromAsar]: DISABLE,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: ENABLE,
    };
    expect(wrongFuses(stock)).toEqual([
      "RunAsNode",
      "EnableNodeOptionsEnvironmentVariable",
      "EnableNodeCliInspectArguments",
      "EnableEmbeddedAsarIntegrityValidation",
      "OnlyLoadAppFromAsar",
      "GrantFileProtocolExtraPrivileges",
    ]);
  });

  it("accepts a binary flipped as wanted", () => {
    const wire = Object.fromEntries(Object.entries(WANTED_FUSES).map(([key, on]) => [key, on ? ENABLE : DISABLE]));
    expect(wrongFuses(wire)).toEqual([]);
  });

  it("is wired into the packaging script, which also builds an asar", () => {
    const script = readFileSync(join(__dirname, "..", "..", "scripts", "package.mjs"), "utf8");
    expect(script).toContain("flipFuses");
    expect(script).toContain("wrongFuses");
    expect(script).toMatch(/asar:\s*true/u);
  });
});
