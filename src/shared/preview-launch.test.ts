import { describe, expect, it } from "vitest";
import { LaunchError, parseLaunch } from "./preview-launch";

const good = { version: 1, title: "Client / project", profile: "/data/project/browser", preview: "http://127.0.0.1:4173", resources: ["https://fonts.gstatic.com"], exports: "/work/tests/e2e" };
const parse = (changes: object): unknown => parseLaunch(JSON.stringify({ ...good, ...changes }));

describe("parseLaunch", () => {
  it("reads a whole file", () => {
    expect({ version: 1, ...parseLaunch(JSON.stringify(good)) }).toStrictEqual(good);
  });

  it.each(Object.keys(good))("needs %s", (field) => {
    expect(() => parse({ [field]: undefined })).toThrow(field);
  });

  it.each([
    [{ version: 2 }],
    [{ more: 1 }],
    [{ title: "a\nb" }],
    [{ title: "a\u202Eb" }],
    [{ title: " " }],
    [{ profile: "relative" }],
    [{ profile: "/a/../b" }],
    [{ profile: "/" }],
    [{ exports: "/a/" }],
    [{ preview: "http://127.0.0.1" }],
    [{ preview: "http://127.0.0.1:80" }],
    [{ preview: "http://127.0.0.1:0" }],
    [{ preview: "http://127.0.0.1:70000" }],
    [{ preview: "http://127.0.0.1:4173/" }],
    [{ preview: "https://127.0.0.1:4173" }],
    [{ preview: "http://localhost:4173" }],
    [{ preview: "http://127.0.0.1:4173@evil.example" }],
    [{ resources: "https://a.example" }],
    [{ resources: ["http://a.example"] }],
    [{ resources: ["https://a.example/x"] }],
    [{ resources: ["https://127.0.0.1"] }],
    [{ resources: ["https://[::1]"] }],
    [{ resources: ["https://localhost"] }],
    [{ resources: ["https://printer.local"] }],
    [{ resources: ["https://*.example"] }],
    [{ resources: Array.from({ length: 21 }, (_, index) => `https://a${String(index)}.example`) }],
  ])("refuses %j", (changes) => {
    expect(() => parse(changes)).toThrow(LaunchError);
  });

  it.each(["", "{", "[]", "null", "1"])("refuses %j", (text) => {
    expect(() => parseLaunch(text)).toThrow(LaunchError);
  });

  it("repeats nothing of the file", () => {
    expect(() => parse({ preview: "http://secret.example" })).toThrow(/^(?!.*secret)/u);
  });
});
