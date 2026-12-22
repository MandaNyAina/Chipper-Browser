import { describe, expect, it } from "vitest";
import { resolveAsset } from "./protocol";

const known: ReadonlySet<string> = new Set(["index.html", "home.html", "history.html", "css/app.css", "js/app.js"]);
const resolve = (url: string): string | null => resolveAsset(new URL(url), known);

describe("resolveAsset", () => {
  it("serves the toolbar for the ui host and a page for its own host", () => {
    expect(resolve("chipper://ui/")).toBe("index.html");
    expect(resolve("chipper://home/")).toBe("home.html");
    expect(resolve("chipper://history")).toBe("history.html");
  });

  it("serves a known file by exact path", () => {
    expect(resolve("chipper://ui/css/app.css")).toBe("css/app.css");
    expect(resolve("chipper://home/js/app.js")).toBe("js/app.js");
  });

  it("refuses a file that is not in the list, and a host with no page", () => {
    expect(resolve("chipper://ui/css/missing.css")).toBeNull();
    expect(resolve("chipper://other/")).toBeNull();
    expect(resolve("chipper://blocklist/")).toBeNull();
  });

  it("refuses paths that climb out of the folder, plain or encoded", () => {
    expect(resolve("chipper://ui/../package.json")).toBeNull();
    expect(resolve("chipper://ui/%2e%2e/package.json")).toBeNull();
    expect(resolve("chipper://ui/css/..%2f..%2fpackage.json")).toBeNull();
    expect(resolve("chipper://ui/css/%2e%2e/%2e%2e/etc/passwd")).toBeNull();
  });

  it("refuses a malformed escape and other schemes", () => {
    expect(resolve("chipper://ui/%E0%A4%A")).toBeNull();
    expect(resolve("https://ui/css/app.css")).toBeNull();
  });

  it("does not match a different case or a trailing-slash variant", () => {
    expect(resolve("chipper://ui/CSS/app.css")).toBeNull();
    expect(resolve("chipper://ui/css/app.css/")).toBeNull();
  });
});
