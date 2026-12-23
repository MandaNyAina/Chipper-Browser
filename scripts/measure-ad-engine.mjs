// Measures what the ad engine costs on the main thread: download + compile, serialize,
// deserialize (what every start does with a cache) and a match. Run: node scripts/measure-ad-engine.mjs
// It downloads the public Ghostery lists once and writes nothing to disk.
import { FiltersEngine, Request, adsAndTrackingLists, fetchLists } from "@ghostery/adblocker";

const ms = (start) => `${(performance.now() - start).toFixed(0)} ms`;

let t = performance.now();
const lists = await fetchLists(fetch, adsAndTrackingLists);
console.log("download:", ms(t), `(${(lists.join("\n").length / 1024 / 1024).toFixed(1)} MiB of rules)`);

t = performance.now();
const engine = FiltersEngine.parse(lists.join("\n"), {});
console.log("compile (blocks the thread it runs on):", ms(t));

t = performance.now();
const bytes = engine.serialize();
console.log("serialize:", ms(t), `(${(bytes.length / 1024 / 1024).toFixed(1)} MiB)`);

t = performance.now();
const restored = FiltersEngine.deserialize(bytes);
console.log("deserialize (cache load):", ms(t));

const urls = ["https://ads.example.com/ads.js", "https://www.google-analytics.com/analytics.js", "https://example.org/app.css"];
const request = (url) => Request.fromRawDetails({ url, sourceUrl: "https://example.org/", type: "script" });
const runs = 20000;
t = performance.now();
for (let i = 0; i < runs; i += 1) {
  restored.match(request(urls[i % urls.length]));
}
console.log("match:", `${((performance.now() - t) / runs * 1000).toFixed(1)} us per request`);
