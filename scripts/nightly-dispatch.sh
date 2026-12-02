#!/usr/bin/env bash
# Start the nightly suites at night (CI speed plan S2).
#
#   scripts/nightly-dispatch.sh            dispatch what is due now (the launchd timer)
#   scripts/nightly-dispatch.sh --plan     tonight's slots, and what each did so far
#   scripts/nightly-dispatch.sh --check    can this host dispatch? reads each entry's
#                                          workflow and branch head; dispatches nothing
#   scripts/nightly-dispatch.sh --dry-run  what a run now would do, without dispatching
#   scripts/nightly-dispatch.sh --install  load the LaunchAgent (every 10 min); --uninstall
#
# WHY. GitHub fires this account's `schedule:` crons about eight hours late:
# every scheduled job from 2026-11-17 to 11-30 was created between 08:00 and
# 17:00 Eastern, so 139 job-hours of "nightly" suites landed on the day's heavy
# lane. This host starts them itself, with `gh workflow run`, in their own
# slots between 00:30 and 04:00 Eastern. The crons stay as they are.
#
# THE MANIFEST ($FLEET_ROOT/nightly-dispatch.tsv, not in git; see
# nightly-dispatch.example.tsv). One entry a line, whitespace-separated:
#
#   <HH:MM Eastern> <heavy|light> <owner/repo> <workflow file> <ref> [idle hours]
#
# At most three heavy entries share a slot (--plan warns), and one run of this
# script dispatches at most three heavy entries, so a host that wakes late does
# not start the whole night at once.
#
# THE IDLE RULE. A dispatch runs every lane: the kit's changes.yml applies its
# idle rule (no lane when the branch has not moved in 26 h) to `schedule` only.
# So this applies it here first: an entry whose branch head is older than its
# idle hours (default 26; 0 = always run) is skipped and logged `skipped-idle`.
#
# THE LOG ($FLEET_ROOT/dashboard/logs/nightly-dispatch.ndjson). One line per
# decision: dispatched, skipped-idle, failed (retried on the next tick, three
# attempts), missed (its slot passed after the 06:00 cutoff). fleetd reads it
# and opens an alert when an entry did not dispatch, or its run had not started
# two hours after the dispatch (lib/nightly.js).
#
# THE CREDENTIAL. `gh` as this user: forge's login keeps its token in
# ~/.config/gh/hosts.yml, which a LaunchAgent and ssh can both read (a keychain
# login could not be read over ssh). Nothing here prints or stores a token.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${FLEET_ROOT:-$(dirname "$HERE")}"
MANIFEST="${FLEET_NIGHTLY_MANIFEST:-$ROOT/nightly-dispatch.tsv}"
LOG="${FLEET_NIGHTLY_LOG:-$ROOT/dashboard/logs/nightly-dispatch.ndjson}"
TZ_EAST="America/New_York"
CUTOFF="${FLEET_NIGHTLY_CUTOFF:-0600}"     # HHMM Eastern: nothing is dispatched after this
MAX_HEAVY="${FLEET_NIGHTLY_MAX_HEAVY:-3}"  # heavy dispatches per run of this script
ATTEMPTS=3
LABEL="com.addisdev.nightly-dispatch"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
GH="${FLEET_GH:-gh}"

MODE=run
NOW_HHMM=""
NIGHT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plan) MODE=plan ;;
    --check) MODE=check ;;
    --dry-run) MODE=dry ;;
    --install) MODE=install ;;
    --uninstall) MODE=uninstall ;;
    --manifest) MANIFEST="$2"; shift ;;
    --log) LOG="$2"; shift ;;
    --now) NOW_HHMM="$2"; shift ;;      # tests: HHMM Eastern
    --night) NIGHT="$2"; shift ;;       # tests: YYYY-MM-DD
    -h | --help) sed -n '2,40p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 64 ;;
  esac
  shift
done

[ -n "$NOW_HHMM" ] || NOW_HHMM="$(TZ="$TZ_EAST" date +%H%M)"
[ -n "$NIGHT" ] || NIGHT="$(TZ="$TZ_EAST" date +%Y-%m-%d)"

json_str() { printf '%s' "${1:-}" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/[[:cntrl:]]/ /g'; }

log_line() { # result repo workflow ref lane slot sha detail attempt
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
  printf '{"ts":%s,"night":"%s","result":"%s","repo":"%s","workflow":"%s","ref":"%s","lane":"%s","slot":"%s","sha":"%s","detail":"%s","attempt":%s}\n' \
    "$(date +%s)" "$NIGHT" "$1" "$(json_str "$2")" "$(json_str "$3")" "$(json_str "$4")" "$5" "$6" \
    "$(json_str "$7")" "$(json_str "$8")" "${9:-1}" >> "$LOG"
}

# Manifest entries as "slot lane repo workflow ref idle", comments and blanks dropped.
entries() {
  [ -f "$MANIFEST" ] || { echo "no manifest at $MANIFEST" >&2; return 1; }
  sed -e 's/#.*//' "$MANIFEST" | awk 'NF >= 5 { print $1, $2, $3, $4, $5, (NF >= 6 ? $6 : 26) }'
}

hhmm() { echo "${1/:/}"; }

# Tonight's lines for one entry: "result attempt" per line, oldest first.
history_of() {
  [ -f "$LOG" ] || return 0
  grep -F "\"night\":\"$NIGHT\"" "$LOG" 2>/dev/null \
    | grep -F "\"repo\":\"$1\"" | grep -F "\"workflow\":\"$2\"" \
    | sed -n 's/.*"result":"\([a-z-]*\)".*"attempt":\([0-9]*\).*/\1 \2/p'
}

# The branch head: "sha epoch-seconds", or nothing when GitHub does not answer.
head_of() {
  local out sha date epoch
  out="$("$GH" api "repos/$1/commits/$2" --jq '.sha + " " + .commit.committer.date' 2>/dev/null)" || return 1
  sha="${out%% *}"; date="${out#* }"
  epoch="$(date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$date" +%s 2>/dev/null)" || epoch=""
  [ -n "$sha" ] && [ -n "$epoch" ] || return 1
  echo "$sha $epoch"
}

install_agent() {
  mkdir -p "$(dirname "$PLIST")" "$HOME/Library/Logs"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$ROOT/scripts/nightly-dispatch.sh</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
    <key>FLEET_ROOT</key><string>$ROOT</string>
  </dict>
  <!-- A timer. Outside 00:00-06:00 Eastern the script exits at once; inside it
       it dispatches each entry whose slot has come, once a night. -->
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/nightly-dispatch.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/nightly-dispatch.log</string>
</dict>
</plist>
PL
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "loaded $LABEL (every 10 min; dispatches 00:00-$CUTOFF Eastern)"
}

case "$MODE" in
  install) install_agent; exit $? ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"; echo "removed $LABEL"; exit 0 ;;
esac

LIST="$(entries)" || exit 1

if [ "$MODE" = plan ]; then
  echo "nightly dispatch, night of $NIGHT (Eastern), manifest $MANIFEST"
  prev=""; heavy=0
  while read -r slot lane repo wf ref idle; do
    [ "$slot" = "$prev" ] || heavy=0
    prev="$slot"
    [ "$lane" = heavy ] && heavy=$((heavy + 1))
    last="$(history_of "$repo" "$wf" | tail -1)"
    printf '  %s  %-5s  %-34s %-26s %-8s idle %sh  %s\n' "$slot" "$lane" "$repo" "$wf" "$ref" "$idle" "${last:-not yet}"
    if [ "$lane" = heavy ] && [ "$heavy" -eq $((MAX_HEAVY + 1)) ]; then
      echo "    warning: more than $MAX_HEAVY heavy entries at $slot" >&2
    fi
  done <<< "$(printf '%s\n' "$LIST" | sort)"
  exit 0
fi

if [ "$MODE" = check ]; then
  rc=0
  "$GH" auth status >/dev/null 2>&1 || { echo "gh is not logged in for $(id -un)"; exit 1; }
  while read -r slot lane repo wf ref idle; do
    state="$("$GH" api "repos/$repo/actions/workflows/$wf" --jq .state 2>/dev/null)" || state="not found"
    h="$(head_of "$repo" "$ref")" || h=""
    age="?"
    [ -n "$h" ] && age="$(( ( $(date +%s) - ${h#* } ) / 3600 ))h"
    printf '  %s %-34s %-26s %-8s workflow %-8s head %s\n' "$slot" "$repo" "$wf" "$ref" "$state" "$age"
    [ "$state" = active ] && [ -n "$h" ] || rc=1
  done <<< "$LIST"
  exit $rc
fi

# run / dry-run: only inside the night.
if [ "$((10#$NOW_HHMM))" -ge "$((10#$CUTOFF))" ]; then
  [ "$MODE" = dry ] && echo "outside the night (now $NOW_HHMM, cutoff $CUTOFF): nothing to do"
  # A slot that passed while this host was away is recorded once as missed, so
  # the dashboard says so instead of waiting for a run that will never come.
  if [ "$MODE" = run ] && [ "$((10#$NOW_HHMM))" -lt 1200 ]; then
    while read -r slot lane repo wf ref idle; do
      [ -z "$(history_of "$repo" "$wf")" ] && log_line missed "$repo" "$wf" "$ref" "$lane" "$slot" "" "its slot passed while the dispatcher was not running (cutoff $CUTOFF Eastern)" 1
    done <<< "$LIST"
  fi
  exit 0
fi

LOCK="$ROOT/.nightly-dispatch.lock"
if [ "$MODE" = run ]; then
  mkdir "$LOCK" 2>/dev/null || { echo "another dispatch is running" >&2; exit 0; }
  trap 'rmdir "$LOCK" 2>/dev/null' EXIT
fi

heavy_sent=0
while read -r slot lane repo wf ref idle; do
  [ "$((10#$(hhmm "$slot")))" -le "$((10#$NOW_HHMM))" ] || continue
  hist="$(history_of "$repo" "$wf")"
  last="$(printf '%s\n' "$hist" | tail -1)"
  case "${last%% *}" in dispatched | skipped-idle | missed) continue ;; esac
  tries="$(printf '%s\n' "$hist" | grep -c '^failed' || true)"
  [ "$tries" -ge "$ATTEMPTS" ] && continue
  if [ "$lane" = heavy ] && [ "$heavy_sent" -ge "$MAX_HEAVY" ]; then
    echo "$repo $wf: waits for the next tick ($MAX_HEAVY heavy dispatched this run)"
    continue
  fi
  h="$(head_of "$repo" "$ref")" || h=""
  sha="${h%% *}"
  if [ -n "$h" ] && [ "${idle:-26}" -gt 0 ]; then
    age=$(( ( $(date +%s) - ${h#* } ) / 3600 ))
    if [ "$age" -ge "$idle" ]; then
      if [ "$MODE" = dry ]; then echo "would skip $repo $wf: $ref has not moved in ${age} h"
      else log_line skipped-idle "$repo" "$wf" "$ref" "$lane" "$slot" "$sha" "$ref has not moved in ${age} h (idle rule ${idle} h)" 1; fi
      continue
    fi
  fi
  if [ "$MODE" = dry ]; then
    echo "would dispatch $repo $wf on $ref (slot $slot, $lane)"
    [ "$lane" = heavy ] && heavy_sent=$((heavy_sent + 1))
    continue
  fi
  if out="$("$GH" workflow run "$wf" -R "$repo" --ref "$ref" 2>&1)"; then
    log_line dispatched "$repo" "$wf" "$ref" "$lane" "$slot" "$sha" "$(printf '%s' "$out" | tail -1)" "$((tries + 1))"
    echo "dispatched $repo $wf on $ref"
    [ "$lane" = heavy ] && heavy_sent=$((heavy_sent + 1))
  else
    log_line failed "$repo" "$wf" "$ref" "$lane" "$slot" "$sha" "$(printf '%s' "$out" | tail -1 | cut -c1-300)" "$((tries + 1))"
    echo "failed $repo $wf: $(printf '%s' "$out" | tail -1)" >&2
  fi
done <<< "$(printf '%s\n' "$LIST" | sort)"
exit 0
