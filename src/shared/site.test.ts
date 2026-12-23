import { expect, it } from "vitest";
import { isOwnSite } from "./site";

it.each([
  ["the same origin", "https://shop.example.com", "https://shop.example.com", true],
  ["a sibling subdomain", "https://shop.example.com", "https://api.example.com", true],
  ["under a suffix of two parts", "https://a.shop.co.uk", "https://b.shop.co.uk", true],
  ["another site", "https://shop.example.com", "https://shop.example.org", false],
  ["another site under a suffix of two parts", "https://a.co.uk", "https://b.co.uk", false],
  ["under a public suffix such as github.io another user's host is another site", "https://me.github.io", "https://you.github.io", false],
  ["a host of github.io itself", "https://me.github.io", "https://github.io", false],
  ["an IP address", "https://10.1.2.3", "https://10.1.2.4", false],
  ["the same IP address, another port", "http://127.0.0.1:1", "http://127.0.0.1:2", false],
  ["the same IP address and port", "http://127.0.0.1:1", "http://127.0.0.1:1", true],
  ["localhost and another port", "http://localhost:1", "http://localhost:2", false],
  ["an unknown suffix", "https://a.shop.intranet", "https://b.shop.intranet", false],
  ["a sibling without encryption", "https://shop.example.com", "http://api.example.com", false],
  ["the same host without encryption", "https://shop.example.com", "http://shop.example.com", false],
  ["not an address", "https://shop.example.com", "", false],
])("%s", (_name, from, to, expected) => {
  expect(isOwnSite(from, to)).toBe(expected);
});
