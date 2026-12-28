#!/usr/bin/env bash
# Shell tests for drain, resume, and unsafe-path handling.
#
#   scripts/test-drain.sh
#
# Builds a fake fleet in a temporary directory — real .runner files, a stub
# svc.sh that records what it was asked to do instead of talking to launchd —
# and drives the real scripts against it.
#
# WHY A STUB svc.sh RATHER THAN A MOCK LAYER
#
# The thing worth testing is that drain-runner.sh calls stop at the right moment
# and does not call it at the wrong one. A stub that appends to a log file
# answers that question exactly, and it does it against the real script rather
# than a copy of its logic, so the test cannot pass while the shipped script is
# broken.
#
# Nothing here touches the live fleet: FLEET_ROOT points at the temp directory
# and every runner in it is fake.
set -uo pipefail

# A session of its own, so the group this runs in is already orphaned, as a
# settled runner's is (runner_hup_safe in stop-idle-runner.sh). From a terminal
# or an agent it is not, and the holds tested below would rightly be refused.
if [ -z "${TEST_DRAIN_SESSION:-}" ]; then
  export TEST_DRAIN_SESSION=1
  exec perl -MPOSIX=setsid -e '
    my $pid = fork; die "fork: $!" unless defined $pid;
    if ($pid) { waitpid $pid, 0; exit($? >> 8 || ($? ? 1 : 0)) }
    setsid; exec @ARGV; die "exec: $!"' bash "$0" "$@"
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"

PASS=0
FAIL=0

ok()   { PASS=$((PASS + 1)); echo "  ok — $1"; }
bad()  { FAIL=$((FAIL + 1)); echo "  FAIL — $1"; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected '$3', got '$2')"; fi; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A fake runner directory: a valid .runner and a stub svc.sh that logs its argv.
make_runner() {
  local dir="$TMP/$1" repo="$2" agent="$3"
  mkdir -p "$dir"
  cat > "$dir/.runner" <<JSON
{"agentName":"$agent","gitHubUrl":"https://github.com/$repo","workFolder":"_work"}
JSON
  cat > "$dir/svc.sh" <<'SVC'
#!/usr/bin/env bash
echo "$1" >> "$(dirname "$0")/svc.log"
exit 0
SVC
  chmod +x "$dir/svc.sh"
}

svc_log() { cat "$TMP/$1/svc.log" 2>/dev/null | tr '\n' ',' ; }

# Runs a command for at most $1 seconds. Not `timeout`: GNU coreutils, which
# GitHub's macOS images do not have, and a missing `timeout` fails at once, so
# every check after it passed or failed against a script that never ran.
bounded() {
  local secs="$1" pid watcher
  shift
  "$@" &
  pid=$!
  ( sleep "$secs"; kill "$pid" 2>/dev/null ) >/dev/null 2>&1 &
  watcher=$!
  wait "$pid" 2>/dev/null
  kill "$watcher" 2>/dev/null
  wait "$watcher" 2>/dev/null
  return 0
}

echo
echo "drain-runner.sh — an idle runner"
make_runner app-ios testowner/app-ios host-app-ios
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-ios --drain >/dev/null 2>&1
check "writes a drain marker" "$([ -f "$TMP/app-ios/.drain" ] && echo yes || echo no)" "yes"
check "marks it drained, not draining" "$(head -1 "$TMP/app-ios/.drain")" "drained"
check "stops the service immediately" "$(svc_log app-ios)" "stop,"
check "writes no drain-stop flag" "$([ -f "$TMP/app-ios/.drain-stop" ] && echo yes || echo no)" "no"

echo
echo "drain-runner.sh — reporting state"
STATE="$(FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-ios 2>&1 | head -1)"
check "reports the drained state" "$STATE" "drained"

echo
echo "drain-runner.sh — resume"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-ios --resume >/dev/null 2>&1
check "removes the drain marker" "$([ -f "$TMP/app-ios/.drain" ] && echo yes || echo no)" "no"
check "starts the service" "$(svc_log app-ios)" "stop,start,"

echo
echo "drain-runner.sh — a runner with no drain marker"
make_runner app-web testowner/app-web host-app-web
OUT="$(FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-web 2>&1)"
case "$OUT" in *"not draining"*) ok "reports it is not draining" ;; *) bad "reports it is not draining (got: $OUT)" ;; esac
check "touches nothing" "$(svc_log app-web)" ""

echo
echo "drain-runner.sh — unsafe paths are refused"
for bad_arg in "../escape" "a/b" ".." "."; do
  if FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" "$bad_arg" --drain >/dev/null 2>&1; then
    bad "refuses '$bad_arg'"
  else
    ok "refuses '$bad_arg'"
  fi
done

echo
echo "drain-runner.sh — a directory that is not a runner"
mkdir -p "$TMP/not-a-runner"
if FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" not-a-runner --drain >/dev/null 2>&1; then
  bad "refuses a directory with no .runner"
else
  ok "refuses a directory with no .runner"
fi

echo
echo "drain-stop-when-idle.sh — a resume cancels an in-flight stop"
make_runner app-api testowner/app-api host-app-api
# No .drain-stop flag: the drain was cancelled before this ran.
"$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-api" 4 >/dev/null 2>&1
check "does not stop a runner whose drain was cancelled" "$(svc_log app-api)" ""

echo
echo "drain-stop-when-idle.sh — stops an idle runner that is flagged"
make_runner app-cli testowner/app-cli host-app-cli
touch "$TMP/app-cli/.drain-stop"
"$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-cli" 10 >/dev/null 2>&1
check "stops the service" "$(svc_log app-cli)" "stop,"
check "clears the drain-stop flag" "$([ -f "$TMP/app-cli/.drain-stop" ] && echo yes || echo no)" "no"
check "leaves a drained marker" "$(head -1 "$TMP/app-cli/.drain" 2>/dev/null)" "drained"

echo
echo "drain-stop-when-idle.sh — gives up rather than waiting forever"
make_runner app-busy testowner/app-busy host-app-busy
mkdir -p "$TMP/app-busy/bin"
touch "$TMP/app-busy/.drain-stop"
# A process whose command line contains the worker path, so the pgrep in the
# script sees the runner as busy for as long as it lives.
sleep 30 &
SLEEP_PID=$!
# The real check is the timeout: with a genuinely busy runner this must return
# without stopping the service. Bounded to 4s so the test is quick.
(
  exec -a "$TMP/app-busy/bin/Runner.Worker fake" sleep 20
) &
FAKE_PID=$!
sleep 0.5
bounded 20 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-busy" 4 >/dev/null 2>&1
check "does not stop a busy runner" "$(svc_log app-busy)" ""
check "leaves the flag for the next attempt" "$([ -f "$TMP/app-busy/.drain-stop" ] && echo yes || echo no)" "yes"
kill "$FAKE_PID" "$SLEEP_PID" 2>/dev/null
wait "$FAKE_PID" "$SLEEP_PID" 2>/dev/null

echo
echo "drain-runner.sh — a busy runner whose worker runs from a versioned bin/"
# An updated runner starts Runner.Worker from bin.<version>/, not bin/.
make_runner app-upd testowner/app-upd host-app-upd
(
  exec -a "$TMP/app-upd/bin.2.337.0/Runner.Worker spawnclient 1 2" sleep 20
) &
UPD_PID=$!
sleep 0.5
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-upd --drain >/dev/null 2>&1
check "is seen as busy and marked draining" "$(head -1 "$TMP/app-upd/.drain")" "draining"
check "is not stopped mid-job" "$(svc_log app-upd)" ""
check "gets the drain-stop flag" "$([ -f "$TMP/app-upd/.drain-stop" ] && echo yes || echo no)" "yes"
bounded 20 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-upd" 3 >/dev/null 2>&1
check "drain-stop-when-idle waits for that worker too" "$(svc_log app-upd)" ""
kill "$UPD_PID" 2>/dev/null
wait "$UPD_PID" 2>/dev/null

echo
echo "drain-stop-when-idle.sh — the worker is its own ancestor"
# The completion hook runs under Runner.Worker and starts this script, so the
# worker it waits for is an ancestor. macOS pgrep skips ancestors without -a,
# which stopped the service mid-hook and orphaned the job on GitHub
# (addisdev/lake-api PR #73, 2026-10-12/13). Here the "worker" is a bash whose
# argv[0] is the worker path, running the script as its child.
make_runner app-anc testowner/app-anc host-app-anc
touch "$TMP/app-anc/.drain-stop"
(
  exec -a "$TMP/app-anc/bin.2.337.0/Runner.Worker spawnclient 1 2" bash -c '"$1" "$2" 3; :' _ \
    "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-anc"
) >/dev/null 2>&1
check "does not stop the service under a live ancestor worker" "$(svc_log app-anc)" ""
check "leaves the flag for the next attempt" "$([ -f "$TMP/app-anc/.drain-stop" ] && echo yes || echo no)" "yes"

echo
echo "drain-stop-when-idle.sh — survives the stop's SIGTERM"
# Unloading the runner's launchd job signals its process group, this script
# included. A svc.sh that SIGTERMs its caller stands in for that.
make_runner app-term testowner/app-term host-app-term
cat > "$TMP/app-term/svc.sh" <<'SVC'
#!/usr/bin/env bash
echo "$1" >> "$(dirname "$0")/svc.log"
kill -TERM "$PPID"
exit 0
SVC
printf 'draining\nrequested_at=1\nby=tiers\n' > "$TMP/app-term/.drain"
touch "$TMP/app-term/.drain-stop"
"$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-term" 10 >/dev/null 2>&1
check "stops the service" "$(svc_log app-term)" "stop,"
check "still records the drain as done" "$(head -1 "$TMP/app-term/.drain" 2>/dev/null)" "drained"
check "and clears the flag" "$([ -f "$TMP/app-term/.drain-stop" ] && echo yes || echo no)" "no"

echo
echo "drain-stop-when-idle.sh — keeps the owner of a controller drain"
make_runner app-own testowner/app-own host-app-own
printf 'draining\nrequested_at=1\nby=tiers\n' > "$TMP/app-own/.drain"
touch "$TMP/app-own/.drain-stop"
"$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/app-own" 10 >/dev/null 2>&1
check "marks it drained" "$(head -1 "$TMP/app-own/.drain" 2>/dev/null)" "drained"
check "keeps by=tiers" "$(sed -n 's/^by=//p' "$TMP/app-own/.drain" 2>/dev/null)" "tiers"

echo
echo "drain-runner.sh --by — owned drains"
make_runner app-tier testowner/app-tier host-app-tier
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-tier --drain --by=tiers >/dev/null 2>&1
check "an owned drain records its owner" "$(sed -n 's/^by=//p' "$TMP/app-tier/.drain")" "tiers"
check "and still stops the idle runner" "$(svc_log app-tier)" "stop,"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-tier --resume --by=tiers >/dev/null 2>&1
check "the owner can resume its own drain" "$([ -f "$TMP/app-tier/.drain" ] && echo yes || echo no)" "no"
check "and the service starts" "$(svc_log app-tier)" "stop,start,"

make_runner app-op testowner/app-op host-app-op
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-op --drain >/dev/null 2>&1
check "an operator drain has no owner line" "$(grep -c '^by=' "$TMP/app-op/.drain")" "0"
OUT="$(FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-op --resume --by=tiers 2>&1)"
case "$OUT" in *"left alone"*) ok "an owned resume refuses an operator drain" ;; *) bad "an owned resume refuses an operator drain (got: $OUT)" ;; esac
check "the operator's marker stays" "$(head -1 "$TMP/app-op/.drain")" "drained"
check "the service is not started" "$(svc_log app-op)" "stop,"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-op --drain --by=tiers >/dev/null 2>&1
check "an owned drain does not take over an operator drain" "$(grep -c '^by=' "$TMP/app-op/.drain")" "0"

make_runner app-take testowner/app-take host-app-take
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-take --drain --by=tiers >/dev/null 2>&1
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-take --drain >/dev/null 2>&1
check "an operator drain takes over a controller drain" "$(grep -c '^by=' "$TMP/app-take/.drain")" "0"

make_runner app-up testowner/app-up host-app-up
OUT="$(FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-up --resume --by=tiers 2>&1)"
case "$OUT" in *"not drained"*) ok "an owned resume of an undrained runner does nothing" ;; *) bad "owned resume of undrained runner (got: $OUT)" ;; esac
check "and does not start the service" "$(svc_log app-up)" ""

echo
echo "drain-runner.sh --by=night-cap — the night cap's drains"
# dashboard/lib/night-cap.js parks runners with this owner and resumes them at
# the end of the window. It must neither take over the tiers controller's
# marker nor stop a runner that is in the middle of a job.
make_runner app-nc testowner/app-nc host-app-nc
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-nc --drain --by=tiers >/dev/null 2>&1
OUT="$(FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-nc --drain --by=night-cap 2>&1)"
case "$OUT" in *"left alone"*) ok "a night-cap drain leaves a tiers drain alone" ;; *) bad "a night-cap drain leaves a tiers drain alone (got: $OUT)" ;; esac
check "the marker stays the controller's" "$(sed -n 's/^by=//p' "$TMP/app-nc/.drain")" "tiers"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-nc --resume --by=night-cap >/dev/null 2>&1
check "and a night-cap resume does not undo it" "$([ -f "$TMP/app-nc/.drain" ] && echo yes || echo no)" "yes"

make_runner app-ncb testowner/app-ncb host-app-ncb
(
  exec -a "$TMP/app-ncb/bin/Runner.Worker spawnclient 1 2" sleep 20
) &
NCB_PID=$!
sleep 0.5
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-ncb --drain --by=night-cap >/dev/null 2>&1
check "a busy runner it drains is marked draining" "$(head -1 "$TMP/app-ncb/.drain")" "draining"
check "with the night cap as owner" "$(sed -n 's/^by=//p' "$TMP/app-ncb/.drain")" "night-cap"
check "and its job is not stopped" "$(svc_log app-ncb)" ""
check "it stops after the job instead" "$([ -f "$TMP/app-ncb/.drain-stop" ] && echo yes || echo no)" "yes"
kill "$NCB_PID" 2>/dev/null
wait "$NCB_PID" 2>/dev/null
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-ncb --resume --by=night-cap >/dev/null 2>&1
check "the night cap resumes its own drain" "$([ -f "$TMP/app-ncb/.drain" ] && echo yes || echo no)" "no"
check "and starts the service" "$(svc_log app-ncb)" "start,"

if FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" app-up --drain '--by=a b' >/dev/null 2>&1; then
  bad "refuses an owner that is not a plain identifier"
else
  ok "refuses an owner that is not a plain identifier"
fi

echo
echo "stop-idle-runner.sh — a job the listener accepted but has not started"
# The listener takes a job a second or two before its worker exists. A fake
# listener plus the runner's own log lines stand in for that moment
# (northwind-3 on ultra, 2026-12-12 15:45:53Z).
stamp() { date -u -v"-${1}S" '+%Y-%m-%d %H:%M:%SZ'; }
make_listener() {
  make_runner "$1" "testowner/$1" "host-$1"
  mkdir -p "$TMP/$1/_diag"
  ( exec -a "$TMP/$1/bin/Runner.Listener run --startuptype service" sleep 60 ) &
  LISTENER_PID=$!
  sleep 0.5
}
DLOG=_diag/Runner_20261212-153316-utc.log
proc_state() { ps -o state= -p "$1" | cut -c1; }
end_listener() { kill "$LISTENER_PID" 2>/dev/null; wait "$LISTENER_PID" 2>/dev/null; }

make_listener l-ack
{
  echo "[$(stamp 9) INFO JobDispatcher] finish job request for job aaa with result: Succeeded"
  echo "[$(stamp 1) INFO BrokerMessageListener] Acknowledging runner request 'bbb'."
} > "$TMP/l-ack/$DLOG"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-ack --drain --by=tiers >/dev/null 2>&1
check "an acknowledged job is not killed" "$(svc_log l-ack)" ""
check "the runner is draining" "$(head -1 "$TMP/l-ack/.drain")" "draining"
check "owned by who drained it" "$(sed -n 's/^by=//p' "$TMP/l-ack/.drain")" "tiers"
check "with the flag for the completion hook" "$([ -f "$TMP/l-ack/.drain-stop" ] && echo yes || echo no)" "yes"
check "and the listener is not left frozen" "$([ "$(proc_state "$LISTENER_PID")" = T ] && echo frozen || echo running)" "running"
bounded 20 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/l-ack" 3 >/dev/null 2>&1
check "drain-stop-when-idle waits for it too" "$(svc_log l-ack)" ""
end_listener

make_listener l-recv
echo "[$(stamp 1) INFO JobDispatcher] Job request 0 for plan ccc job ddd received." > "$TMP/l-recv/$DLOG"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-recv --drain >/dev/null 2>&1
check "a received job is not killed" "$(svc_log l-recv)" ""
end_listener

# The next job acknowledged before the last one is closed: the newest line is
# about the old job, and the listener holds the new one.
make_listener l-over
{
  echo "[$(stamp 40) INFO JobDispatcher] Job request 0 for plan ccc job aaa received."
  echo "[$(stamp 2) INFO BrokerMessageListener] Acknowledging runner request 'bbb'."
  echo "[$(stamp 1) INFO JobDispatcher] finish job request for job aaa with result: Succeeded"
} > "$TMP/l-over/$DLOG"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-over --drain --by=tiers >/dev/null 2>&1
check "a job acknowledged before the last one closed is not killed" "$(svc_log l-over)" ""
end_listener

# One it acknowledged and could not acquire is not held.
make_listener l-exc
{
  echo "[$(stamp 3) INFO BrokerMessageListener] Acknowledging runner request 'bbb'."
  echo "[$(stamp 2) ERR  Runner] Caught exception from acquiring job message: gone"
} > "$TMP/l-exc/$DLOG"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-exc --drain --by=tiers >/dev/null 2>&1
check "a job it could not acquire does not block a drain" "$(svc_log l-exc)" "stop,"
end_listener

make_listener l-idle
echo "[$(stamp 5) INFO JobDispatcher] finish job request for job aaa with result: Succeeded" > "$TMP/l-idle/$DLOG"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-idle --drain >/dev/null 2>&1
check "a listener whose last job finished is stopped" "$(svc_log l-idle)" "stop,"
check "marked drained" "$(head -1 "$TMP/l-idle/.drain")" "drained"
check "with no flag left" "$([ -f "$TMP/l-idle/.drain-stop" ] && echo yes || echo no)" "no"
check "and is thawed so it can exit" "$([ "$(proc_state "$LISTENER_PID")" = T ] && echo frozen || echo running)" "running"
end_listener

make_listener l-old
echo "[$(stamp 900) INFO BrokerMessageListener] Acknowledging runner request 'eee'." > "$TMP/l-old/$DLOG"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-old --drain >/dev/null 2>&1
check "a job acknowledged long ago that never started does not block a drain" "$(svc_log l-old)" "stop,"
end_listener

echo
echo "drain-stop-when-idle.sh — a busy runner whose next job is already queued"
# forge 2026-12-13: a drained runner finished a job at 18:07:16Z and was
# running the next at 18:07:18Z, every job for 70 minutes, while marked
# draining, because the listener took the next job before a poll could see the
# worker gone. The
# fake listener here does what that one did: half a second after the worker
# exits it acknowledges the next job and starts a new worker. The fake svc.sh
# stop ends it, as unloading the LaunchAgent ends the real one.
make_queued_runner() {
  local name="$2" tail_s="$3" broker="${4:-yes}" d="$1/$2" flow=""
  mkdir -p "$d/_diag" "$d/bin"
  [ "$broker" = yes ] && flow=',"useV2Flow":true'
  printf '{"agentName":"host-%s","gitHubUrl":"https://github.com/testowner/%s","workFolder":"_work"%s}\n' \
    "$name" "$name" "$flow" > "$d/.runner"
  cat > "$d/svc.sh" <<'SVC'
#!/usr/bin/env bash
here="$(cd "$(dirname "$0")" && pwd)"
echo "$1" >> "$here/svc.log"
[ "$1" = stop ] && pkill -TERM -f "$here/bin/Runner\.Listener"
exit 0
SVC
  chmod +x "$d/svc.sh"
  # The job that is ending: its worker lives on for the hook's tail and the
  # report of its result.
  ( exec -a "$d/bin/Runner.Worker spawnclient 1 2" sleep "$tail_s" ) &
  WORKER_PID=$!
  ( exec -a "$d/bin/Runner.Listener run --startuptype service" bash -c '
      d="$1"
      while pgrep -a -f "$d/bin/Runner\.Worker" >/dev/null; do sleep 0.2; done
      sleep 0.5
      echo "[$(date -u "+%Y-%m-%d %H:%M:%SZ") INFO BrokerMessageListener] Acknowledging runner request '"'"'next'"'"'." >> "$d/_diag/Runner_20261213-120300-utc.log"
      touch "$d/next-job"
      ( exec -a "$d/bin/Runner.Worker spawnclient 3 4" sleep 30 ) &
      echo $! > "$d/next-worker.pid"
      wait
    ' _ "$d" ) >/dev/null 2>&1 &
  LISTENER_PID=$!
  # Killed at the end of each case; disowned so bash does not report it.
  disown "$LISTENER_PID"
  sleep 0.5
}
end_queued_runner() {
  local d="$1/$2"
  [ -f "$d/next-worker.pid" ] && kill "$(cat "$d/next-worker.pid")" 2>/dev/null
  kill -CONT "$LISTENER_PID" 2>/dev/null
  kill "$WORKER_PID" "$LISTENER_PID" 2>/dev/null
  wait "$WORKER_PID" "$LISTENER_PID" 2>/dev/null
}
alive() { kill -0 "$1" 2>/dev/null && echo alive || echo gone; }
has() { [ -e "$1" ] && echo yes || echo no; }
frozen() { [ "$(proc_state "$1")" = T ] && echo frozen || echo running; }

make_queued_runner "$TMP" q-next 3
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-next --drain --by=tiers >/dev/null 2>&1
check "the busy runner is marked draining" "$(head -1 "$TMP/q-next/.drain")" "draining"
check "and keeps running its job" "$(svc_log q-next)" ""
# Started the way the completion hook starts it: while the worker is alive.
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-next" 20 >/dev/null 2>&1 &
DSW_PID=$!
sleep 1
check "the listener is held while the last job finishes" "$(frozen "$LISTENER_PID")" "frozen"
check "the job itself is not touched" "$(alive "$WORKER_PID")" "alive"
wait "$DSW_PID" 2>/dev/null
check "it never takes the next job" "$(has "$TMP/q-next/next-job")" "no"
check "the service stops after the job" "$(svc_log q-next)" "stop,"
check "the listener has exited" "$(sleep 0.5; alive "$LISTENER_PID")" "gone"
check "the marker reads drained" "$(head -1 "$TMP/q-next/.drain")" "drained"
check "still the controller's" "$(sed -n 's/^by=//p' "$TMP/q-next/.drain")" "tiers"
check "the flag is cleared" "$(has "$TMP/q-next/.drain-stop")" "no"
check "and the lock given back" "$(has "$TMP/q-next/.drain-freeze.lock")" "no"
end_queued_runner "$TMP" q-next

echo
echo "drain-stop-when-idle.sh — a job the stop dropped"
# GitHub had already sent this listener its next job when the stop came, so it
# acknowledges it as it exits and the job is lost to this runner (forge,
# 2026-12-22..28: 1,148 of 3,802 stops). GitHub ends a job after two or three of
# these, so the next runner of the repository keeps the job it is offered.
drop_note() { echo "$TMP/.drain-drops/testowner_$1"; }
# The runner folder, and the repository it serves if that is another one.
serve_repo() { sed -i '' "s#testowner/$1#testowner/$2#" "$TMP/$1/.runner"; }
make_dropping_runner() {
  make_queued_runner "$TMP" "$1" 2
  serve_repo "$1" q-repo
  # What the stop finds on its way: the acknowledgement of a job already sent.
  cat > "$TMP/$1/svc.sh" <<'SVC'
#!/usr/bin/env bash
here="$(cd "$(dirname "$0")" && pwd)"
echo "$1" >> "$here/svc.log"
if [ "$1" = stop ]; then
  echo "[$(date -u "+%Y-%m-%d %H:%M:%SZ") INFO BrokerMessageListener] Acknowledging runner request 'lost'." >> "$here/_diag/Runner_20261213-120300-utc.log"
  echo "[$(date -u "+%Y-%m-%d %H:%M:%SZ") ERR  Runner] Caught exception from acquiring job message: canceled" >> "$here/_diag/Runner_20261213-120300-utc.log"
  pkill -TERM -f "$here/bin/Runner\.Listener"
fi
exit 0
SVC
}
make_dropping_runner q-drop
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-drop --drain --by=tiers >/dev/null 2>&1
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-drop" 20 >/dev/null 2>&1
check "the first runner stops as before" "$(svc_log q-drop)" "stop,"
check "marked drained" "$(head -1 "$TMP/q-drop/.drain")" "drained"
check "and the drop is noted for its repository" "$(has "$(drop_note q-repo)")" "yes"
end_queued_runner "$TMP" q-drop

# An operator's drain and one of the whole host still take nothing.
make_queued_runner "$TMP" q-op 2
serve_repo q-op q-repo
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-op --drain >/dev/null 2>&1
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-op" 20 >/dev/null 2>&1
check "a runner an operator drained takes no job for it" "$(has "$TMP/q-op/next-job")" "no"
check "and stops" "$(svc_log q-op)" "stop,"
check "the note stays" "$(has "$(drop_note q-repo)")" "yes"
end_queued_runner "$TMP" q-op

# Another repository's runner has nothing to make up for.
make_queued_runner "$TMP" q-other 2
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-other --drain --by=tiers >/dev/null 2>&1
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-other" 20 >/dev/null 2>&1
check "another repository's runner takes no next job" "$(has "$TMP/q-other/next-job")" "no"
end_queued_runner "$TMP" q-other

make_queued_runner "$TMP" q-keep 2
serve_repo q-keep q-repo
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-keep --drain --by=tiers >/dev/null 2>&1
bounded 40 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-keep" 6 >/dev/null 2>&1
check "the next runner of the repository keeps its next job" "$(has "$TMP/q-keep/next-job")" "yes"
check "and is not stopped under it" "$(svc_log q-keep)" ""
check "the job runs" "$(alive "$(cat "$TMP/q-keep/next-worker.pid" 2>/dev/null)")" "alive"
check "it stops after that one: the flag stays" "$(has "$TMP/q-keep/.drain-stop")" "yes"
check "the note is used up" "$(has "$(drop_note q-repo)")" "no"
check "and the lock given back" "$(has "$TMP/q-keep/.drain-freeze.lock")" "no"
# That job ends: its hook starts the script again, and this time it stops.
kill "$(cat "$TMP/q-keep/next-worker.pid")" 2>/dev/null
sleep 0.5
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-keep" 10 >/dev/null 2>&1
check "after it the runner stops" "$(svc_log q-keep)" "stop,"
end_queued_runner "$TMP" q-keep

# Let go with nothing queued: it is stopped idle, and the note waits.
make_listener l-none
printf '{"agentName":"host-l-none","gitHubUrl":"https://github.com/testowner/q-repo","useV2Flow":true}\n' > "$TMP/l-none/.runner"
# The job that is ending was received a moment ago and is not closed in the log.
echo "[$(stamp 3) INFO JobDispatcher] Job request 0 for plan ccc job ddd received." > "$TMP/l-none/$DLOG"
( exec -a "$TMP/l-none/bin/Runner.Worker spawnclient 1 2" sleep 2 ) &
WORKER_PID=$!
printf 'draining\nrequested_at=1\nby=tiers\n' > "$TMP/l-none/.drain"
touch "$TMP/l-none/.drain-stop" "$(drop_note q-repo)"
( sleep 4; echo "[$(stamp 0) INFO JobDispatcher] finish job request for job ddd with result: Succeeded" >> "$TMP/l-none/$DLOG" ) &
bounded 40 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/l-none" 20 >/dev/null 2>&1
check "let go with nothing queued, it is stopped" "$(svc_log l-none)" "stop,"
check "marked drained" "$(head -1 "$TMP/l-none/.drain")" "drained"
check "and the note stays for the next runner" "$(has "$(drop_note q-repo)")" "yes"
end_listener
wait "$WORKER_PID" 2>/dev/null

# A note from yesterday is about a job GitHub has given up on.
touch -t "$(date -v-25H +%Y%m%d%H%M)" "$(drop_note q-repo)"
make_queued_runner "$TMP" q-stale 2
serve_repo q-stale q-repo
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-stale --drain --by=tiers >/dev/null 2>&1
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-stale" 20 >/dev/null 2>&1
check "a day-old note is ignored" "$(has "$TMP/q-stale/next-job")" "no"
end_queued_runner "$TMP" q-stale
rm -rf "$TMP/.drain-drops"

echo
echo "drain-stop-when-idle.sh — a resume while the listener is held"
make_queued_runner "$TMP" q-res 30
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-res --drain >/dev/null 2>&1
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-res" 20 >/dev/null 2>&1 &
DSW_PID=$!
sleep 1
check "the listener is held" "$(frozen "$LISTENER_PID")" "frozen"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" q-res --resume >/dev/null 2>&1
check "a resume lets it go at once" "$(frozen "$LISTENER_PID")" "running"
wait "$DSW_PID" 2>/dev/null
check "the hold ends without a stop" "$(svc_log q-res)" "start,"
check "no marker is left" "$(has "$TMP/q-res/.drain")" "no"
check "no flag is left" "$(has "$TMP/q-res/.drain-stop")" "no"
check "no lock is left" "$(has "$TMP/q-res/.drain-freeze.lock")" "no"
kill "$WORKER_PID" 2>/dev/null
wait "$WORKER_PID" 2>/dev/null
sleep 1.5
check "and the resumed runner takes its next job" "$(has "$TMP/q-res/next-job")" "yes"
end_queued_runner "$TMP" q-res

echo
echo "drain-stop-when-idle.sh — the hold is bounded"
# A frozen listener renews no job lock; a job whose tail runs past the bound
# gets its listener back, and the poll takes over.
make_queued_runner "$TMP" q-max 30
touch "$TMP/q-max/.drain-stop"
printf 'draining\nrequested_at=1\n' > "$TMP/q-max/.drain"
FLEET_DRAIN_FREEZE_MAX_S=2 bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-max" 4 >/dev/null 2>&1
check "past the bound the listener is let go" "$(frozen "$LISTENER_PID")" "running"
check "the job is still not touched" "$(alive "$WORKER_PID")" "alive"
check "nothing is stopped" "$(svc_log q-max)" ""
check "the flag stays for the next attempt" "$(has "$TMP/q-max/.drain-stop")" "yes"
check "and the lock is given back" "$(has "$TMP/q-max/.drain-freeze.lock")" "no"
end_queued_runner "$TMP" q-max

echo
echo "drain-stop-when-idle.sh — a runner not on the broker flow is not held"
# Off the broker flow the listener reports the job itself after the worker
# exits, so it must not be frozen through that.
make_queued_runner "$TMP" q-old 3 no
touch "$TMP/q-old/.drain-stop"
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-old" 2 >/dev/null 2>&1 &
DSW_PID=$!
sleep 1
check "the listener runs on" "$(frozen "$LISTENER_PID")" "running"
wait "$DSW_PID" 2>/dev/null
end_queued_runner "$TMP" q-old

echo
echo "drain-stop-when-idle.sh — a listener whose group cannot be settled"
# A fake listener in a group of its own under this shell: its count is 1, and
# nothing this test can exit brings it down. Freezing it would leave its group
# one exit away from a hangup, so it must run on.
make_runner q-uns testowner/q-uns host-q-uns
printf '{"agentName":"host-q-uns","useV2Flow":true}\n' > "$TMP/q-uns/.runner"
touch "$TMP/q-uns/.drain-stop"
( exec -a "$TMP/q-uns/bin/Runner.Worker spawnclient 1 2" sleep 60 ) &
WORKER_PID=$!
set -m
( exec -a "$TMP/q-uns/bin/Runner.Listener run --startuptype service" sleep 60 ) &
LISTENER_PID=$!
set +m
sleep 0.5
check "its group is one exit from a hangup" "$(/bin/ps -o jobc= -p "$LISTENER_PID" | tr -d ' ')" "1"
"$ROOT/scripts/drain-stop-when-idle.sh" "$TMP/q-uns" 8 >/dev/null 2>&1 &
DSW_PID=$!
SEEN=running
while kill -0 "$DSW_PID" 2>/dev/null; do
  [ "$(proc_state "$LISTENER_PID")" = T ] && SEEN=frozen
  sleep 0.1
done
wait "$DSW_PID" 2>/dev/null
check "it is never frozen" "$SEEN" "running"
check "the job is not touched" "$(alive "$WORKER_PID")" "alive"
check "nothing is stopped" "$(svc_log q-uns)" ""
check "the flag stays for the next job" "$(has "$TMP/q-uns/.drain-stop")" "yes"
check "and the lock is given back" "$(has "$TMP/q-uns/.drain-freeze.lock")" "no"
kill "$WORKER_PID" "$LISTENER_PID" 2>/dev/null
wait "$WORKER_PID" "$LISTENER_PID" 2>/dev/null

echo
echo "drain-stop-when-idle.sh — the first job of a service launchd just started"
# ultra 2026-12-18: 25 jobs passed every step and died at "Complete job".
# Their listener was frozen when a helper of the completion hook exited, which
# orphaned the runner's process group, and macOS sent all of it SIGHUP. Only a
# real launchd job has the process group that does this, so this is one, in the
# runner's shape: a service, a listener, and a worker whose hook starts the
# real script and a detached helper. The helper waits for the freeze (or 6 s)
# and exits; the worker then reports.
LD="$TMP/launchd-job"
LABEL="test.actions-runners.drain.$$"
DOMAIN="gui/$(id -u)"
launchctl print "$DOMAIN" >/dev/null 2>&1 || DOMAIN="user/$(id -u)"
mkdir -p "$LD/bin" "$LD/_diag" "$LD/scripts"
# Copies, since launchd jobs may not read a checkout under ~/Desktop or
# ~/Documents.
cp "$ROOT/scripts/drain-stop-when-idle.sh" "$ROOT/scripts/stop-idle-runner.sh" "$LD/scripts/"
printf '{"agentName":"host-launchd-job","useV2Flow":true}\n' > "$LD/.runner"
printf 'draining\nrequested_at=1\nby=tiers\n' > "$LD/.drain"
touch "$LD/.drain-stop"
cat > "$LD/svc.sh" <<'SVC'
#!/usr/bin/env bash
here="$(cd "$(dirname "$0")" && pwd)"
echo "$1" >> "$here/svc.log"
[ "$1" = stop ] && pkill -TERM -f "$here/bin/Runner\.Listener"
exit 0
SVC
cat > "$LD/helper.sh" <<'HELPER'
#!/usr/bin/env bash
for _ in $(seq 60); do
  case "$(/bin/ps -o state= -p "$(cat "$1/listener.pid")")" in T*) touch "$1/saw-frozen"; break ;; esac
  sleep 0.1
done
touch "$1/helper-done"
HELPER
cat > "$LD/worker.sh" <<'WORKER'
d="$1"
RUNNER_TRACKING_ID="" nohup "$d/scripts/drain-stop-when-idle.sh" "$d" 30 >/dev/null 2>&1 &
( "$d/helper.sh" "$d" >/dev/null 2>&1 & )
while [ ! -f "$d/helper-done" ]; do sleep 0.1; done
sleep 1
touch "$d/reported"
WORKER
cat > "$LD/runsvc.sh" <<'RUNSVC'
#!/usr/bin/env bash
d="$1"
( exec -a "$d/bin/Runner.Listener run --startuptype service" sleep 60 ) &
listener=$!
echo "$listener" > "$d/listener.pid"
/bin/ps -o jobc= -p "$listener" | tr -d ' ' > "$d/jobc"
( exec -a "$d/bin/Runner.Worker spawnclient 1 2" bash "$d/worker.sh" "$d" ) &
wait "$listener"
# The service outlives the script's last write, so the marker can be read.
for _ in $(seq 50); do [ -f "$d/.drain-stop" ] || break; sleep 0.1; done
exit 0
RUNSVC
chmod +x "$LD"/*.sh
cat > "$LD/job.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>$LD/runsvc.sh</string><string>$LD</string></array>
<key>RunAtLoad</key><true/><key>SessionCreate</key><true/><key>ProcessType</key><string>Interactive</string>
</dict></plist>
PLIST
if launchctl bootstrap "$DOMAIN" "$LD/job.plist" 2>/dev/null; then
  for _ in $(seq 150); do
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -q 'state = not running' && break
    sleep 0.2
  done
  ENDED="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null | sed -nE 's/.*last (terminating signal|exit code) = (.*)/\2/p' | head -1)"
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
  check "its group starts one exit from a hangup" "$(cat "$LD/jobc" 2>/dev/null)" "1"
  check "the listener is held" "$(has "$LD/saw-frozen")" "yes"
  check "the worker lives to report its job" "$(has "$LD/reported")" "yes"
  check "the service is stopped, not hung up" "$ENDED" "0"
  check "by the drain" "$(svc_log launchd-job)" "stop,"
  check "the marker reads drained" "$(head -1 "$LD/.drain")" "drained"
else
  bad "launchd refused the test job in $DOMAIN, so the hangup is not tested"
fi

echo
echo "stop-idle-runner.sh — a listener another drain holds"
make_listener l-held
echo "[$(stamp 5) INFO JobDispatcher] finish job request for job aaa with result: Succeeded" > "$TMP/l-held/$DLOG"
sleep 60 &
HOLDER_PID=$!
mkdir "$TMP/l-held/.drain-freeze.lock"
echo "$HOLDER_PID" > "$TMP/l-held/.drain-freeze.lock/pid"
kill -STOP "$LISTENER_PID"
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-held --drain >/dev/null 2>&1
check "is counted busy, not stopped" "$(svc_log l-held)" ""
check "and is not let go under the holder" "$(frozen "$LISTENER_PID")" "frozen"
check "the holder's lock stays" "$(cat "$TMP/l-held/.drain-freeze.lock/pid" 2>/dev/null)" "$HOLDER_PID"
kill "$HOLDER_PID" 2>/dev/null
wait "$HOLDER_PID" 2>/dev/null
FLEET_ROOT="$TMP" "$ROOT/scripts/drain-runner.sh" l-held --drain >/dev/null 2>&1
check "a holder that died is taken over and the drain goes ahead" "$(svc_log l-held)" "stop,"
check "with the listener let go" "$(frozen "$LISTENER_PID")" "running"
check "and no lock left" "$(has "$TMP/l-held/.drain-freeze.lock")" "no"
end_listener

echo
echo "host-drain.sh --off / --on — a busy runner with work queued"
QHOST="$(mktemp -d)"
make_queued_runner "$QHOST" hq-busy 3
FLEET_ROOT="$QHOST" "$ROOT/scripts/host-drain.sh" --off >/dev/null 2>&1
check "--off leaves the busy runner draining" "$(head -1 "$QHOST/hq-busy/.drain")" "draining"
bounded 30 "$ROOT/scripts/drain-stop-when-idle.sh" "$QHOST/hq-busy" 20 >/dev/null 2>&1
check "it takes no next job" "$(has "$QHOST/hq-busy/next-job")" "no"
check "and stops after its current one" "$(cat "$QHOST/hq-busy/svc.log" 2>/dev/null | tr '\n' ',')" "stop,"
check "the host's drain completes" "$(head -1 "$QHOST/hq-busy/.drain")" "drained"
check "owned by the host" "$(sed -n 's/^by=//p' "$QHOST/hq-busy/.drain")" "host"
end_queued_runner "$QHOST" hq-busy
FLEET_ROOT="$QHOST" "$ROOT/scripts/host-drain.sh" --on >/dev/null 2>&1
check "--on resumes it" "$(has "$QHOST/hq-busy/.drain")" "no"
check "and starts it" "$(cat "$QHOST/hq-busy/svc.log" 2>/dev/null | tr '\n' ',')" "stop,start,"
rm -rf "$QHOST"

echo
echo "host-drain.sh --off / --on — the whole host"
HOST_TMP="$(mktemp -d)"
make_host_runner() {
  local dir="$HOST_TMP/$1"
  mkdir -p "$dir"
  cat > "$dir/.runner" <<JSON
{"agentName":"$2","gitHubUrl":"https://github.com/testowner/$1","workFolder":"_work"}
JSON
  cat > "$dir/svc.sh" <<'SVC'
#!/usr/bin/env bash
echo "$1" >> "$(dirname "$0")/svc.log"
exit 0
SVC
  chmod +x "$dir/svc.sh"
}
host_log() { cat "$HOST_TMP/$1/svc.log" 2>/dev/null | tr '\n' ',' ; }
make_host_runner h-idle host-h-idle
make_host_runner h-busy host-h-busy
make_host_runner h-op host-h-op
printf 'drained\nrequested_at=1\n' > "$HOST_TMP/h-op/.drain"
(
  exec -a "$HOST_TMP/h-busy/bin/Runner.Worker spawnclient 1 2" sleep 20
) &
HOST_BUSY_PID=$!
sleep 0.5

FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --off >/dev/null 2>&1
check "--off marks the host off" "$(head -1 "$HOST_TMP/.drain" 2>/dev/null)" "off"
check "an idle runner is drained by the host" "$(sed -n 's/^by=//p' "$HOST_TMP/h-idle/.drain")" "host"
check "and stopped now" "$(host_log h-idle)" "stop,"
check "a busy runner is draining, not stopped" "$(head -1 "$HOST_TMP/h-busy/.drain")" "draining"
check "its job is not interrupted" "$(host_log h-busy)" ""
check "it gets the drain-stop flag" "$([ -f "$HOST_TMP/h-busy/.drain-stop" ] && echo yes || echo no)" "yes"
check "an operator's drain is left alone" "$(grep -c '^by=' "$HOST_TMP/h-op/.drain")" "0"
OUT="$(FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --status 2>&1)"
case "$OUT" in "host is off"*) ok "--status reports off" ;; *) bad "--status reports off (got: $OUT)" ;; esac
kill "$HOST_BUSY_PID" 2>/dev/null
wait "$HOST_BUSY_PID" 2>/dev/null

if FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --resume >/dev/null 2>&1; then
  bad "--resume refuses a host that is off"
else
  ok "--resume refuses a host that is off"
fi
check "and leaves it off" "$(head -1 "$HOST_TMP/.drain" 2>/dev/null)" "off"
FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --drain >/dev/null 2>&1
check "--drain does not downgrade off to paused" "$(head -1 "$HOST_TMP/.drain" 2>/dev/null)" "off"

FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --on >/dev/null 2>&1
check "--on removes the host marker" "$([ -f "$HOST_TMP/.drain" ] && echo yes || echo no)" "no"
check "the host's idle runner is resumed" "$([ -f "$HOST_TMP/h-idle/.drain" ] && echo yes || echo no)" "no"
check "and started" "$(host_log h-idle)" "stop,start,"
check "the busy one is resumed too" "$([ -f "$HOST_TMP/h-busy/.drain" ] && echo yes || echo no)" "no"
check "and its pending stop is cancelled" "$([ -f "$HOST_TMP/h-busy/.drain-stop" ] && echo yes || echo no)" "no"
check "the operator's runner stays drained" "$(head -1 "$HOST_TMP/h-op/.drain")" "drained"
check "and is not started" "$(host_log h-op)" ""

FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --drain >/dev/null 2>&1
check "--drain still pauses placement only" "$(head -1 "$HOST_TMP/.drain")" "drained"
check "and touches no runner" "$(host_log h-idle)" "stop,start,"
OUT="$(FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --status 2>&1)"
case "$OUT" in *"new runners paused"*) ok "--status reports paused" ;; *) bad "--status reports paused (got: $OUT)" ;; esac
FLEET_ROOT="$HOST_TMP" "$ROOT/scripts/host-drain.sh" --resume >/dev/null 2>&1
check "--resume clears a pause" "$([ -f "$HOST_TMP/.drain" ] && echo yes || echo no)" "no"
rm -rf "$HOST_TMP"

echo
echo "health.sh — a drained runner is not a fault"
HEALTH_TMP="$(mktemp -d)"
make_health_runner() {
  local dir="$HEALTH_TMP/$1"
  mkdir -p "$dir"
  cat > "$dir/.runner" <<JSON
{"agentName":"$3","gitHubUrl":"https://github.com/$2","workFolder":"_work"}
JSON
  cat > "$dir/svc.sh" <<'SVC'
#!/usr/bin/env bash
echo "$1" >> "$(dirname "$0")/svc.log"
exit 0
SVC
  chmod +x "$dir/svc.sh"
}
make_health_runner drained-one testowner/drained-one host-drained-one
printf 'drained\n' > "$HEALTH_TMP/drained-one/.drain"
# health.sh calls gh, which will fail in a temp fleet — that is fine, the
# assertion is about the drained runner being skipped before any of that.
OUT="$(FLEET_ROOT="$HEALTH_TMP" "$ROOT/health.sh" 2>&1)"
case "$OUT" in *"skipped — drained"*) ok "skips the drained runner" ;; *) bad "skips the drained runner (got: $OUT)" ;; esac
check "does not restart it" "$(cat "$HEALTH_TMP/drained-one/svc.log" 2>/dev/null | tr '\n' ',')" ""
OUT="$(FLEET_ROOT="$HEALTH_TMP" "$ROOT/health.sh" --repair 2>&1)"
check "--repair does not revive it either" "$(cat "$HEALTH_TMP/drained-one/svc.log" 2>/dev/null | tr '\n' ',')" ""
rm -rf "$HEALTH_TMP"

echo
echo "-----------------------------------------"
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
