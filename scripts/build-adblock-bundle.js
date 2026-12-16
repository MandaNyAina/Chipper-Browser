#!/usr/bin/env node
// Builds resources/adblock-engine.bin: the ads + tracking filter engine, serialized, so a
// freshly installed app blocks ads from its very first request even when offline.
// The serialization is tied to the installed @ghostery/adblocker version (ENGINE_VERSION);
// the app falls back to fetching lists if the bundle can't be loaded.
// A download failure only prints a loud warning (an existing bundle is kept) and exits 0.
const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'resources', 'adblock-engine.bin');

async function main() {
  const { FiltersEngine } = require('@ghostery/adblocker');
  const fetch = require('cross-fetch').default || require('cross-fetch');
  const engine = await FiltersEngine.fromPrebuiltAdsAndTracking(fetch);
  const bytes = engine.serialize();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out + '.tmp';
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, out);
  console.log(`[adblock-bundle] wrote ${out} (${(bytes.length / 1024 / 1024).toFixed(1)} MiB)`);
}

main().catch((e) => {
  const bar = '!'.repeat(72);
  console.warn(`\n${bar}\n[adblock-bundle] WARNING: could not download the ad lists: ${e && e.message}`);
  console.warn(fs.existsSync(out)
    ? '[adblock-bundle] Keeping the previously built (possibly OLD) resources/adblock-engine.bin.'
    : '[adblock-bundle] The app will be built WITHOUT a bundled ad-block engine: on a first launch\n[adblock-bundle] while offline there will be no ad blocking until the lists can be fetched.');
  console.warn(`${bar}\n`);
});
