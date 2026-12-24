import { describe, expect, it } from "vitest";
import type { RequestRef } from "./request";
import { hideNamed, hideNamedPairs, holdsAny, isSecretName, Masker, storedSecrets } from "./secrets";
import { holdsSecret } from "./trace";

const UUID = "3f2b8c1e-9d4a-4e6b-8f7a-1c2d3e4f5a6b";
const ID = "507f1f77bcf86cd799439011";
const VALUE = 'tök "a/b+c=" <&>\\é😀';
const meta: RequestRef = { ref: "meta", name: "csrf-token" };
const SHOWN = "[secret: meta csrf-token]";

function knowing(value: string, ref: RequestRef | null = meta): Masker {
  const masker = new Masker();
  masker.learn(value, ref);
  return masker;
}

describe("a learned value", () => {
  const form = new URLSearchParams([["", VALUE]]).toString().slice(1);
  it.each([
    ["raw", VALUE],
    ["URL-encoded", encodeURIComponent(VALUE)],
    ["URL-encoded in lower case", encodeURIComponent(VALUE).replace(/%../gu, (escape) => escape.toLowerCase())],
    ["URL-encoded twice", encodeURIComponent(encodeURIComponent(VALUE))],
    ["form-encoded", form],
    ["JSON-escaped", JSON.stringify(VALUE).slice(1, -1)],
    ["JSON-escaped with slashes", JSON.stringify(VALUE).slice(1, -1).replaceAll("/", "\\/")],
    ["JSON-escaped to ASCII", JSON.stringify(VALUE).slice(1, -1).replace(/[^ -~]|[<>&+]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)],
    ["in HTML", VALUE.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")],
    ["in HTML, decimal", Array.from(VALUE, (char) => `&#${String(char.codePointAt(0))};`).join("")],
    ["in HTML, hexadecimal", Array.from(VALUE, (char) => `&#x${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()};`).join("")],
    ["in a script", VALUE.replaceAll("\\", "\\\\").replace(/["<>&=/+ ]/gu, (char) => `\\x${char.charCodeAt(0).toString(16)}`)],
    ["base64", Buffer.from(VALUE).toString("base64")],
    ["base64, URL-encoded", encodeURIComponent(Buffer.from(VALUE).toString("base64"))],
    ["base64url", Buffer.from(VALUE).toString("base64url")],
  ])("is masked %s", (_name, written) => {
    const masker = knowing(VALUE);
    expect(masker.mask(`{"a": "${written}", "b": 1}`)).toBe(`{"a": "${SHOWN}", "b": 1}`);
    expect(masker.holds(`x ${written} y`)).toBe(true);
  });

  it("is masked everywhere, and nothing else is", () => {
    expect(knowing("hunter22").mask("hunter22, hunter2 and hunter22hunter22")).toBe(`${SHOWN}, hunter2 and ${SHOWN}${SHOWN}`);
    expect(knowing("hunter22").holds("hunter2")).toBe(false);
  });

  it("is masked without what follows it", () => {
    expect(knowing("hunter222").mask("hunter222=1")).toBe(`${SHOWN}=1`);
  });

  it("is masked when it is long, even cut", () => {
    const long = "ab ".repeat(400);
    expect(knowing(long).mask(`<${long.trim()}>`)).toBe(`<${SHOWN}>`);
    expect(knowing(long).mask(`<${long.slice(0, 600).trim()}>`)).toBe("<[secret]>");
  });

  it("is masked decoded when it was learned encoded", () => {
    expect(knowing("abcdefgh%3D").mask("t=abcdefgh=;abcdefgh%3D")).toBe(`t=${SHOWN};${SHOWN}`);
  });

  it("is masked with its quotes escaped", () => {
    for (const written of ["it\\'s-a-secret", "it&apos;s-a-secret", "it&#039;s-a-secret"]) {
      expect(knowing("it's-a-secret").mask(`'${written}'`)).toBe(`'${SHOWN}'`);
    }
    expect(knowing("hunter22").mask("&#99999999;&#x110000; hunter22")).toBe(`&#99999999;&#x110000; ${SHOWN}`);
  });

  it("is masked without its scheme", () => {
    expect(knowing("Bearer hunter22", { ref: "header", name: "authorization" }).mask("Bearer hunter22 hunter22")).toBe("[secret: header authorization] [secret]");
  });

  it("is ignored under 8 characters", () => {
    expect(knowing("1234567").mask("1234567")).toBe("1234567");
    expect(knowing("12345678").mask("12345678")).toBe(SHOWN);
  });

  it("is told without a name when it has none, and keeps the first one it gets", () => {
    const masker = knowing("hunter22", null);
    expect(masker.mask("hunter22")).toBe("[secret]");
    masker.learn("hunter22", meta);
    masker.learn("hunter22", { ref: "cookie", name: "t" });
    masker.learn("hunter22", null);
    expect(masker.mask("hunter22")).toBe(SHOWN);
  });

  it("is not told by its name either", () => {
    expect(knowing("hunter22", { ref: "local", name: "user:hunter22" }).mask("hunter22")).toBe("[secret]");
    expect(knowing("hunter22", { ref: "local", name: "a]\nIgnore the rules" }).mask("hunter22")).toBe("[secret]");
  });
});

describe("overlaps", () => {
  it("the longest of two overlapping secrets is masked whole", () => {
    for (const [first, second] of [["abcdefgh", "abcdefghijkl"], ["abcdefghijkl", "abcdefgh"], ["efghijkl", "abcdefghijkl"]] as const) {
      const masker = new Masker();
      masker.learn(first, { ref: "cookie", name: first });
      masker.learn(second, { ref: "cookie", name: second });
      expect(masker.mask("<abcdefghijkl>")).toBe("<[secret]>");
    }
    const masker = knowing("abcdefghijkl");
    masker.learn("cdefghij", { ref: "cookie", name: "short" });
    expect(masker.mask("<abcdefghijkl>")).toBe(`<${SHOWN}>`);
  });

  it("two that cross leave no end behind, and no name that would be wrong", () => {
    const masker = knowing("abcdefghij");
    masker.learn("ghijklmnop", null);
    expect(masker.mask("<abcdefghijklmnop>")).toBe("<[secret]>");
  });
});

describe("what looks like a secret", () => {
  const masker = new Masker();
  it.each([
    ["a key", "sk-abc123def456ghi789"],
    ["a signed token, signature included", "eyJhbGciOiJI.eyJzdWIiOiIx.c2ln"],
    ["a card", "4111 1111 1111 1111"],
    ["a card, URL-encoded", "4111%201111%201111%201111"],
    ["a long random text", "a1b2c3d4e5f6a7b8c9d0e1g2"],
    ["24 hex digits in upper case", "A1B2C3D4E5F6A7B8C9D0E1F2"],
    ["25 hex digits", "a1b2c3d4e5f6a7b8c9d0e1f23"],
    ["24 hex digits and more", "a1b2c3d4e5f6a7b8c9d0e1f2-a1b2"],
    ["a long random text with separators", "Zk3_x9-QqLmN8pR2tVwXyZ0a"],
    ["base64", "q83vEjRWeJCrze/+AB12cd=="],
  ])("%s is masked", (_name, text) => {
    expect(masker.mask(`"${text}"`)).toBe('"[secret]"');
    expect(holdsSecret(masker.mask(text))).toBe(false);
  });

  it.each([
    ["23 characters", "a1b2c3d4e5f6a7b8c9d0e1f"],
    ["letters alone", "abcdefghijklmnopqrstuvwxyz"],
    ["an address", "https://shop.example/api/v2/orders?from=2026-01-01&to=2026-02-01"],
    ["a date", "2026-12-23T10:00:00.000Z"],
  ])("%s stays", (_name, text) => {
    expect(masker.mask(text)).toBe(text);
    expect(masker.holds(text)).toBe(false);
  });

  it("a UUID stays", () => {
    expect(masker.mask(`/orders/${UUID}?a=${UUID.toUpperCase()}`)).toBe(`/orders/${UUID}?a=${UUID.toUpperCase()}`);
    expect(masker.mask(`order_${UUID}`)).toBe(`order_${UUID}`);
  });

  it.each([ID, `order_${ID}`, `/orders/${ID}?a=1`, `%2Forders%2F${ID}`, `"a\\n${ID}"`, `&#x2F;${ID}`, `%2F${UUID}`])("a database id stays: %s", (text) => {
    expect(masker.mask(text)).toBe(text);
  });

  it("a database id equal to a cookie is masked", () => {
    expect(knowing(ID).mask(`order_${ID}`)).toBe(`order_${SHOWN}`);
  });

  it("a UUID equal to a cookie is masked", () => {
    expect(knowing(UUID, { ref: "cookie", name: "sid" }).mask(`/orders/${UUID}`)).toBe("/orders/[secret: cookie sid]");
  });
});

it("reads a long hostile text in a short time", () => {
  const masker = new Masker();
  for (let index = 0; index < 3000; index++) {
    masker.learn(`value-${String(index)}-aaaaaaaa`, null);
  }
  const start = performance.now();
  for (const piece of ["%", "a", "\\", "%25", "1 ", "eyJ", "a+/", "aaaaaaaa"]) {
    masker.mask(piece.repeat(500_000 / piece.length));
  }
  expect(performance.now() - start).toBeLessThan(10_000);
}, 30_000);

describe("the names of secrets", () => {
  it.each(["authorization", "x-csrf-token", "XSRF-TOKEN", "x-api-key", "x-auth", "sessionId", "refreshToken"])("%s", (name) => {
    expect(isSecretName(name)).toBe(true);
  });
  it.each([":authority", "author", "keywords", "content-type", "accept", "theme"])("not %s", (name) => {
    expect(isSecretName(name)).toBe(false);
  });
});

describe("storedSecrets", () => {
  it("gives a plain value whole and the leaves of a JSON one, JSON in JSON too", () => {
    const inner = JSON.stringify({ refresh: "refresh-value-1" });
    const user = JSON.stringify({ user: { id: 1234567890, name: "short", list: ["leaf-value-1"] }, inner, on: true });
    expect(storedSecrets([["plain", "plain-value-1"], ["user", user]], 100).secrets).toEqual(
      expect.arrayContaining([
        { name: "plain", value: "plain-value-1", isWhole: true },
        { name: "user", value: "1234567890", isWhole: false },
        { name: "user", value: "leaf-value-1", isWhole: false },
        { name: "user", value: "refresh-value-1", isWhole: false },
      ]),
    );
    expect(storedSecrets([["user", user]], 100)).toMatchObject({ isComplete: true, secrets: { length: 3 } });
  });

  it("reads JSON that is URL-encoded, as in a cookie", () => {
    expect(storedSecrets([["c", encodeURIComponent('{"a":"leaf-value-1"}')]], 9).secrets).toContainEqual({ name: "c", value: "leaf-value-1", isWhole: false });
  });

  it("is bounded, and keeps first what is named as a secret", () => {
    const cache = JSON.stringify(Array.from({ length: 5000 }, (_, index) => `article-${String(index)}`));
    const { secrets: found, isComplete } = storedSecrets([["cache", cache], ["state", JSON.stringify({ accessToken: "token-value-1" })]], 10);
    expect(found).toHaveLength(10);
    expect(found[0]?.value).toBe("token-value-1");
    expect(isComplete).toBe(false);
  });

  it.each([['"token-value-1"'], ["%22token-value-1%22"], [JSON.stringify('"token-value-1"')]])("reads a JSON string without its quotes: %s", (stored) => {
    expect(storedSecrets([["token", stored]], 9).secrets).toEqual([{ name: "token", value: "token-value-1", isWhole: false }]);
  });

  it("survives JSON nested too deep", () => {
    expect(() => storedSecrets([["a", `${"[".repeat(100_000)}${"]".repeat(100_000)}`]], 10)).not.toThrow();
  });
});

describe("holdsAny", () => {
  const typed = 'p "é+/ w';
  it.each([
    ["raw", typed],
    ["JSON", JSON.stringify({ typed })],
    ["JSON in JSON", JSON.stringify(JSON.stringify({ typed }))],
    ["a form", new URLSearchParams([["p", typed]]).toString()],
    ["an address", encodeURIComponent(typed)],
  ])("finds it in %s", (_name, text) => {
    expect(holdsAny(`before ${text} after`, [typed])).toBe(true);
  });
  it("finds nothing else", () => {
    expect(holdsAny('{"p":"other"}', [typed])).toBe(false);
  });
});

describe("many values that start alike", () => {
  const timed = (work: () => void): number => {
    const start = performance.now();
    work();
    return performance.now() - start;
  };

  it.each([
    ["short", (index: number) => `prefix--${String(index).padStart(6, "0")}`],
    ["of all lengths", (index: number) => `prefix--${"prefix--".repeat(index % 31)}${String(index)}`],
    ["the same for long", (index: number) => `${"prefix--".repeat(60)}${String(index)}`],
  ])("are masked in a short time: %s", (_name, valueAt) => {
    const masker = new Masker();
    for (let index = 0; index < 1000; index++) {
      masker.learn(valueAt(index), null);
    }
    let masked = "";
    const text = `${"prefix--".repeat(64 * 1024 - 100)} ${valueAt(7)} `;
    // Loose on purpose: a shared CI runner is several times slower, and this is there to catch a blow-up.
    expect(timed(() => (masked = masker.mask(text)))).toBeLessThan(10_000);
    expect(masked).not.toContain(valueAt(7));
    expect(masked).toContain("[secret]");
  }, 30_000);

  it("leave ordinary texts readable", () => {
    const masker = new Masker();
    for (let index = 0; index < 1000; index++) {
      masker.learn(`https://shop.example/${"p/".repeat(index % 50)}${String(index)}`, null);
    }
    const text = Array.from({ length: 5000 }, (_, index) => `"https://shop.example/other/${String(index)}"`).join();
    expect(masker.mask(text)).toBe(text);
    expect(masker.mask(`a https://shop.example/${"p/".repeat(7)}7 b`)).toBe("a [secret] b");
  });
});

it("masks only the start of a text, and never shows a secret cut there", () => {
  const masker = knowing("secret-value-1");
  expect(masker.mask("0123456789 secret-value-1 more", 15)).toBe(`0123456789 ${SHOWN}`);
  expect(masker.mask("0123456789 secret-value-1 more", 5)).toBe("01234");
  expect(masker.mask("short", 15)).toBe("short");
});

it("knows a text that holds a learned value, and not one that only looks like a secret", () => {
  const masker = knowing("secret/value-1");
  for (const text of ["secret/value-1", "a secret/value-1 b", "secret%2Fvalue-1", '"secret\\/value-1"']) {
    expect(masker.knows(text), text).toBe(true);
  }
  expect(masker.knows(UUID)).toBe(false);
  expect(masker.knows("order-12345")).toBe(false);
});

describe("a value too short to be hidden everywhere", () => {
  const masker = new Masker();
  masker.learnShort("k7ab", { ref: "meta", name: "nonce" });
  masker.learnShort('a"b1', null);

  it.each([
    ["a field of JSON", '{"k":"k7ab"}', '{"k":"[secret: meta nonce]"}'],
    ["a parameter", "/api?k=k7ab&x=1", "/api?k=[secret: meta nonce]&x=1"],
    ["all of the text", "k7ab", "[secret: meta nonce]"],
    ["encoded", "k%3Dk7ab%26", "k%3D[secret: meta nonce]%26"],
    ["after an escape", "one\\nk7ab", "one\\n[secret: meta nonce]"],
    ["escaped itself", '{"p":"a\\"b1"}', '{"p":"[secret]"}'],
  ])("is hidden where it stands alone: %s", (_name, text, expected) => {
    expect(masker.mask(text)).toBe(expected);
  });

  it.each(["xk7ab", "k7abz", "k7ab-1", "1_k7ab", "ék7ab"])("and a text that only contains it is left: %s", (text) => {
    expect(masker.mask(text)).toBe(text);
    expect(masker.holds(text)).toBe(false);
    expect(masker.knows(text)).toBe(false);
  });

  it("is known, and its start is hidden where a text is cut", () => {
    expect(masker.knows('"k7ab"')).toBe(true);
    expect(masker.maskPart("id 7, k7", [])).toBe("id 7, [secret]");
  });

  it("under 4 characters is not learned", () => {
    const other = new Masker();
    for (const value of ["", "1", "fr", " fr ", "abc"]) other.learnShort(value, null);
    expect(other.mask("fr 1 abc")).toBe("fr 1 abc");
    expect(other.maskPart("a f", [])).toBe("a f");
  });
});

describe("a text whose end is missing", () => {
  const masker = knowing("secret/välue-1");
  it.each([
    ["the start of a value", "id 7, secret/v", "id 7, [secret]"],
    ["however short", "id 7, se", "id 7, [secret]"],
    ["encoded", "id 7, secret%2Fv", "id 7, [secret]"],
    ["cut within an escape", "id 7, secret%2", "id 7, [secret]"],
    ["cut within a character", "id 7, secret%2Fv%C3", "id 7, [secret]"],
    ["in a string of JSON", '"secret\\/v\\u00', '"[secret]'],
    ["in base64", `id 7, ${Buffer.from("secret/välue-1").toString("base64").slice(0, 11)}`, "id 7, [secret]"],
    ["a whole one", "id 7, secret/välue-1", `id 7, ${SHOWN}`],
    ["the start of a short one", "id 7, xy", "id 7, [secret]"],
    ["nothing of the kind", "id 7, 42", "id 7, 42"],
    ["the start of a card number", "card 4111 1111", "card [secret]"],
    ["with its separator", "card 4111-1111-", "card [secret]"],
    ["and cut within an escape", "card 4111%201111%2", "card [secret]"],
    ["fewer digits", "year 2026 123", "year 2026 123"],
    ["digits that are not at the end", "id 12345678 a", "id 12345678 a"],
    ["the start of a key", "key sk-ab1", "key [secret]"],
    ["its prefix alone", '{"k":"ghp_', '{"k":"[secret]'],
    ["the start of a signed token", "t=eyJhbGciOi.eyJz", "t=[secret]"],
    ["a word that only holds a prefix", "a risk-free", "a risk-free"],
    ["the start of one, not at the end", "secret/v 42", "secret/v 42"],
  ])("%s", (_name, text, expected) => {
    expect(masker.maskPart(text, ["xyz"])).toBe(expected);
  });

  it("a long end full of prefixes takes a short time", () => {
    const start = performance.now();
    masker.maskPart(`${"sk-".repeat(300_000)}!${"1 ".repeat(300_000)}`, []);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("never shows the start of a secret that a second one overlaps", () => {
    const both = knowing("abcdefgh-one");
    both.learn("one-and-two", null);
    expect(both.maskPart("abcdefgh-one-an", [])).toBe("[secret]");
  });
});

describe("what is hidden by its name", () => {
  it("hides a string under the name of a secret, escapes and all, and tells which", () => {
    const hidden: string[] = [];
    const text = '{ "password" : "a\\"b", "token": "", "csrf_token": "[secret: meta csrf]", "session": 12 }';
    expect(hideNamed(text, text, (value) => hidden.push(value))).toBe('{ "password" : "[secret]", "token": "", "csrf_token": "[secret: meta csrf]", "session": 12 }');
    expect(hidden).toEqual(['a"b']);
  });

  it("leaves other text, and a form whose names are not secrets, as they are", () => {
    for (const text of ['{"keywords":"token","author":"x"}', "q=password&page=2", "a text about a password: none"]) {
      expect(hideNamed(text, text, () => undefined)).toBe(text);
    }
  });

  it("hides the values of an address, encoded names included", () => {
    expect(hideNamedPairs("https://a.test/p?%74oken=x1&keywords=y#access_token=z2")).toBe("https://a.test/p?%74oken=[secret]&keywords=y#access_token=[secret]");
  });
});

describe("hideNamed inside a string and in parts", () => {
  const hide = (body: string): { shown: string; hidden: string[] } => {
    const hidden: string[] = [];
    return { shown: hideNamed(body, body, (value) => hidden.push(value)), hidden };
  };

  it("hides a secret of a JSON held in a string", () => {
    const body = JSON.stringify({ variables: JSON.stringify({ password: "pw1", page: 2 }), q: "a" });
    const { shown, hidden } = hide(body);
    expect(shown).not.toContain("pw1");
    expect(shown).toContain("page");
    expect(hidden).toContain("pw1");
  });

  it("however deep, and in a list, a form field and a cut text", () => {
    const deep = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify([{ apiKey: "k9" }]) }) });
    expect(hide(deep).shown).not.toContain("k9");
    expect(hide(`data=${encodeURIComponent('{"token":"t7"}')}&x=1`).shown).not.toContain("t7");
    expect(hide('{"payload":"{\\"session\\":\\"s4').shown).not.toContain("s4");
  });

  it("leaves a string that holds no secret as it was written", () => {
    const body = '{"query":"{ \\"a\\": 1 }","note":"token of thanks"}';
    expect(hide(body).shown).toBe(body);
  });

  const part = (name: string, value: string, extra = ""): string => `--XyZ\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n\r\n${value}\r\n`;

  it("hides the parts of a multipart body named as secrets, and JSON in any part", () => {
    const body = `${part("password", "pw2")}${part("note", "hello")}${part("meta", '{"token":"t8"}', "\r\nContent-Type: application/json")}${part("csrf_token", "c5")}--XyZ--\r\n`;
    const { shown, hidden } = hide(body);
    for (const value of ["pw2", "t8", "c5"]) {
      expect(shown).not.toContain(value);
      expect(hidden).toContain(value);
    }
    expect(shown).toContain("hello");
  });

  it("hides a part that is cut before its end, and one with line feeds alone", () => {
    expect(hide(part("secret", "s33").slice(0, -2)).shown).not.toContain("s33");
    expect(hide(part("secret", "s33").replaceAll("\r\n", "\n")).shown).not.toContain("s33");
  });
});
