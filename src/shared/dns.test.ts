import { describe, expect, it } from "vitest";
import { DEFAULT_DOH_TEMPLATE, isDohTemplate, secureDnsOptions } from "./dns";

describe("isDohTemplate", () => {
  it("accepts an https URL template", () => {
    expect(isDohTemplate("https://cloudflare-dns.com/dns-query")).toBe(true);
    expect(isDohTemplate("https://dns.google/dns-query{?dns}")).toBe(true);
  });

  it("refuses anything that is not https, so a lookup is never sent in the clear", () => {
    expect(isDohTemplate("http://dns.example/dns-query")).toBe(false);
    expect(isDohTemplate("tls://1.1.1.1")).toBe(false);
    expect(isDohTemplate("1.1.1.1")).toBe(false);
    expect(isDohTemplate("")).toBe(false);
  });

  it("refuses a template with credentials in it", () => {
    expect(isDohTemplate("https://user:pass@dns.example/dns-query")).toBe(false);
  });
});

describe("secureDnsOptions", () => {
  it("asks the secure server first and keeps the system resolver as the fallback", () => {
    expect(secureDnsOptions()).toEqual({
      enableBuiltInResolver: true,
      secureDnsMode: "automatic",
      secureDnsServers: [DEFAULT_DOH_TEMPLATE],
    });
  });

  it("uses a valid custom server", () => {
    expect(secureDnsOptions("https://dns.quad9.net/dns-query").secureDnsServers).toEqual(["https://dns.quad9.net/dns-query"]);
  });

  it("falls back to the default for an unusable server instead of passing it on", () => {
    expect(secureDnsOptions("http://plain.example/").secureDnsServers).toEqual([DEFAULT_DOH_TEMPLATE]);
  });
});
