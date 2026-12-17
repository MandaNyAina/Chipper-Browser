#!/bin/bash
# Hardening bench (debug build only): popups, tab strip, filter lists, privacy.
#   scripts/hardening-bench/run.sh [TAG]
# Env: BENCH_OUT (default /tmp/chipper-hardening-bench), LISTS_MODE=fetch|cache (fetch: the app
# downloads the fixture lists in lists/ from the local server; cache: they are pre-seeded
# into the profile), WATCH (seconds before the app is killed, default 240), ONLY.
# Needs `cargo build -p chipper-app --bins && cargo run -p chipper-app --bin bundle` first.
# Everything is local: scratch HOME and profile, fixture pages and lists, fixture hosts
# mapped to 127.0.0.1. Never touches the real profile.
set -u
D="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$D/../.." && pwd)"
TAG=${1:-run}
OUT=${BENCH_OUT:-/tmp/chipper-hardening-bench}/$TAG
[ -d "$OUT" ] && mv "$OUT" "$OUT.old.$$"
mkdir -p "$OUT/profile/adblock" "$OUT/home" "$OUT/shots"
printf '# bench list\nads.test.example\n' > "$OUT/profile/blocklist.txt"
PORT=${PORT:-8799}
python3 -I "$D/server.py" $PORT "$OUT/hits.jsonl" & SP=$!
sleep 1
APP="$REPO/target/bundle-debug/Chipper Browser.app/Contents/MacOS/Chipper Browser"
ENVV=(CHIPPER_SELFTEST_ONLY=${ONLY:-hardening})
if [ "${LISTS_MODE:-fetch}" = "fetch" ]; then
  ENVV+=("CHIPPER_ADLIST_FIXTURE_BASE=http://127.0.0.1:$PORT/lists")
else
  cat "$D"/lists/*.txt > "$OUT/profile/adblock/lists.txt"
  ENVV+=(CHIPPER_NO_ADLIST_FETCH=1)
fi
env HOME="$OUT/home" CHIPPER_SELFTEST=http://127.0.0.1:$PORT \
  CHIPPER_SELFTEST_HOST_RULES="MAP *.test.example 127.0.0.1, MAP *.test.example. 127.0.0.1, MAP *.other-site.example 127.0.0.1" \
  CHIPPER_PROFILE_DIR="$OUT/profile" CHIPPER_SELFTEST_SHOTS="$OUT/shots" "${ENVV[@]}" \
  "$APP" > "$OUT/selftest.out" 2> "$OUT/selftest.err" &
AP=$!
( sleep ${WATCH:-240}; kill $AP 2>/dev/null ) & WD=$!
wait $AP; echo "app exit: $?" > "$OUT/exit.txt"
kill $WD 2>/dev/null
curl -s http://127.0.0.1:$PORT/hits > "$OUT/hits.json"
kill $SP; wait $SP 2>/dev/null
sleep 3
echo "stray: $(pgrep -f 'bundle-debug/Chipper Browser' | wc -l | tr -d ' ')" >> "$OUT/exit.txt"
python3 -I - "$OUT" <<'PY'
import json, sys
out = sys.argv[1]
rep = None
for line in open(out + "/selftest.out"):
    if line.startswith("SELFTEST_REPORT "):
        rep = json.loads(line[len("SELFTEST_REPORT "):])
hits = [h for h in json.load(open(out + "/hits.json")) if h["path"] != "/hits"]
ad = [h for h in hits if "ad=" in h["path"] and "clean" not in h["host"]]
print("SUMMARY", json.dumps({"all_pass": rep and rep["all_pass"], "passed": rep and rep["passed"], "total": rep and rep["total"],
  "failed": [c["name"] for c in (rep or {}).get("checks", []) if not c["pass"]],
  "server_requests": len(hits), "requests_to_fixture_ad_urls": len(ad)}))
PY
cat "$OUT/exit.txt"
