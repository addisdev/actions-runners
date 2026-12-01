#!/usr/bin/env bash
# Tests for scripts/nightly-dispatch.sh, with a stand-in `gh`.
#   bash scripts/test-nightly-dispatch.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
ok() { if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); else echo "  FAIL  $1 — expected '$3', got '$2'"; FAIL=$((FAIL + 1)); fi; }

# The stand-in: branch heads from $T/heads (repo ref epoch), dispatches
# appended to $T/dispatched, a repo listed in $T/refuse fails to dispatch.
cat > "$T/gh" <<'GH'
#!/usr/bin/env bash
T="$(dirname "$0")"
case "$1" in
  api)
    path="$2"; repo="${path#repos/}"; repo="${repo%%/commits/*}"; ref="${path##*/commits/}"
    line="$(grep -F "$repo $ref " "$T/heads" | head -1)"
    [ -n "$line" ] || exit 1
    epoch="${line##* }"
    printf 'abc123 %s\n' "$(date -u -r "$epoch" +%Y-%m-%dT%H:%M:%SZ)" ;;
  workflow)
    wf="$3"; repo="$5"
    if grep -qx "$repo" "$T/refuse" 2>/dev/null; then echo "HTTP 403: Resource not accessible" >&2; exit 1; fi
    echo "$repo $wf $7" >> "$T/dispatched"
    echo "✓ Created workflow_dispatch event for $wf at $7" ;;
  auth) exit 0 ;;
esac
GH
chmod +x "$T/gh"
now="$(date +%s)"
fresh=$((now - 3600)); stale=$((now - 30 * 3600))
cat > "$T/heads" <<EOF
o/a develop $fresh
o/b develop $fresh
o/c develop $fresh
o/d develop $fresh
o/idle develop $stale
o/main main $stale
EOF
cat > "$T/m.tsv" <<'EOF'
# comment
00:30  heavy  o/a     ci.yml   develop
00:30  heavy  o/b     ci.yml   develop
00:30  heavy  o/c     ci.yml   develop
00:30  heavy  o/d     ci.yml   develop
00:30  light  o/idle  e2e.yml  develop
01:00  heavy  o/main  ios.yml  main  0
EOF
run() { FLEET_GH="$T/gh" FLEET_ROOT="$T" bash "$HERE/nightly-dispatch.sh" --manifest "$T/m.tsv" --log "$T/log" --night 2026-12-02 "$@"; }
results() { sed -n 's/.*"result":"\([a-z-]*\)","repo":"\([^"]*\)".*/\1 \2/p' "$T/log" | sort | tr '\n' ',' ; }

echo "== before the first slot nothing happens =="
run --now 0015 >/dev/null
ok "no log before 00:30" "$( [ -f "$T/log" ] && echo yes || echo no)" "no"

echo "== at 00:30: three heavy at most, the idle branch skipped =="
run --now 0031 >/dev/null
ok "three heavy dispatched" "$(wc -l < "$T/dispatched" | tr -d ' ')" "3"
ok "idle entry skipped" "$(grep -c '"result":"skipped-idle","repo":"o/idle"' "$T/log")" "1"
ok "the dispatch carries the branch head" "$(grep -c '"sha":"abc123"' "$T/log")" "4"

echo "== the next tick sends the fourth, and nothing twice =="
run --now 0041 >/dev/null
ok "four dispatched in all" "$(wc -l < "$T/dispatched" | tr -d ' ')" "4"
run --now 0051 >/dev/null
ok "still four" "$(wc -l < "$T/dispatched" | tr -d ' ')" "4"

echo "== idle 0 always runs; the 01:00 slot waits for 01:00 =="
ok "main not yet" "$(grep -c 'o/main' "$T/dispatched")" "0"
run --now 0100 >/dev/null
ok "main dispatched at 01:00 though stale" "$(grep -c 'o/main ios.yml main' "$T/dispatched")" "1"

echo "== a refused dispatch is retried, three attempts =="
: > "$T/log"; : > "$T/dispatched"; echo "o/a" > "$T/refuse"
for t in 0031 0041 0051 0101; do run --now "$t" >/dev/null 2>&1; done
ok "three failed attempts, no fourth" "$(grep -c '"result":"failed","repo":"o/a"' "$T/log")" "3"
ok "the error is kept" "$(grep -c 'HTTP 403' "$T/log")" "3"
rm -f "$T/refuse"

echo "== a host that slept through the night records missed slots =="
: > "$T/log"; : > "$T/dispatched"
run --now 0700 >/dev/null
ok "every entry missed" "$(grep -c '"result":"missed"' "$T/log")" "6"
ok "nothing dispatched after the cutoff" "$(wc -l < "$T/dispatched" | tr -d ' ')" "0"
run --now 0710 >/dev/null
ok "missed is written once" "$(grep -c '"result":"missed"' "$T/log")" "6"

echo "== dry-run dispatches nothing =="
: > "$T/log"; : > "$T/dispatched"
out="$(run --now 0031 --dry-run)"
ok "dry-run says what it would do" "$(printf '%s\n' "$out" | grep -c '^would dispatch')" "3"
ok "dry-run sends nothing" "$(wc -l < "$T/dispatched" | tr -d ' ')" "0"
ok "dry-run logs nothing" "$(wc -c < "$T/log" | tr -d ' ')" "0"

echo "== plan lists every entry with its state =="
run --now 0031 >/dev/null
out="$(run --plan 2>/dev/null)"
ok "six entries" "$(printf '%s\n' "$out" | grep -c '^  [0-9]')" "6"
ok "a done entry shows its result" "$(printf '%s\n' "$out" | grep 'o/a ' | grep -c 'dispatched 1')" "1"
ok "four heavy at 00:30 warns" "$(run --plan 2>&1 >/dev/null | grep -c 'more than 3 heavy')" "1"

echo
echo "passed $PASS, failed $FAIL"
[ "$FAIL" -eq 0 ]
