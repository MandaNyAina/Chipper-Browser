import { describe, expect, it } from "vitest";
import { checkExportFolder, exportStem } from "./export-folder";

describe("checkExportFolder", () => {
  it("takes an absolute folder as it is written, without its last slash", () => {
    expect(checkExportFolder("/Users/me/project/e2e/")).toBe("/Users/me/project/e2e");
    expect(checkExportFolder("/Users/me/Mon projet")).toBe("/Users/me/Mon projet");
  });

  it("refuses what is not plainly a folder", () => {
    for (const folder of ["e2e", "~/e2e", "./e2e", "", "/", "/a/../etc", "/a/./b", "/a//b", "/a\0b", "/a\nb", `/${"a".repeat(2000)}`]) {
      expect(() => checkExportFolder(folder), JSON.stringify(folder)).toThrow("folder");
    }
  });
});

describe("exportStem", () => {
  it("keeps the name of the test, or takes one that was asked for", () => {
    expect(exportStem(null, "add-to-cart.spec.ts")).toBe("add-to-cart");
    expect(exportStem("checkout", "x.spec.ts")).toBe("checkout");
    expect(exportStem("checkout.spec.ts", "x.spec.ts")).toBe("checkout");
  });

  it("refuses a name that could be a path or something else than a test", () => {
    for (const name of ["../x", "a/b", ".env", "x.ts", "X", "a".repeat(65), ""]) {
      expect(() => exportStem(name, "x.spec.ts"), name).toThrow("file name");
    }
  });
});
