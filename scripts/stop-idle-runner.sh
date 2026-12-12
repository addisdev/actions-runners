#!/usr/bin/env bash
# Stop a runner's service only if it holds no job, without racing GitHub.
# Sourced by drain-runner.sh and drain-stop-when-idle.sh; not run by itself.
#
#   . scripts/stop-idle-runner.sh
#   stop_idle_runner <runner-dir>    # 0 stopped, 1 it holds a job: left running
#
# WHY "NO Runner.Worker" IS NOT "IDLE"
#
# Runner.Listener accepts a job a second or two before it starts Runner.Worker,
# and with work queued GitHub hands a runner its next job in the same second the
# last one ends. A drain that looked for a worker, found none and stopped the
# service then killed a job the listener had just accepted. GitHub has no way to
# take that job back: it waits ten minutes and fails it with "lost communication
# with the server", which reads as a starved host. On 2026-12-12 ultra's disk
# crossed its floor every few minutes, each crossing drained the host, and three
# HomeLake jobs went red this way inside an hour (homelake-3 acknowledged a job
# at 15:45:53Z and was told to stop at 15:45:54Z).
#
# So the listener is frozen (SIGSTOP) before the question is asked. Frozen, it
# can accept nothing new, and its own log says whether it already had. If it
# holds a job it is let go and the caller treats the runner as busy. If not, the
# stop is sent while it is still frozen and only then is it let go, so the first
# thing it does on waking is exit. A job GitHub offers in between was never
# acknowledged, and goes to another runner.

# The seconds an accepted job may take to show a worker. Past this the log line
# is about a job that died or was never acquired, not one about to start.
: "${FLEET_ACCEPTED_JOB_S:=120}"

runner_has_worker() {
  # -a: macOS pgrep skips its own ancestors otherwise (drain-stop-when-idle.sh).
  pgrep -a -f "$1/bin(\.[^/]+)?/Runner\.Worker" >/dev/null 2>&1
}

# The newest listener log's last word on jobs: accepted and not finished, and
# recent enough that its worker may still be on the way.
runner_accepted_job() {
  local log last at now
  # shellcheck disable=SC2012  # runner-written names: no spaces or newlines
  log="$(ls -t "$1"/_diag/Runner_*.log 2>/dev/null | head -1)"
  [ -n "$log" ] || return 1
  last="$(grep -E 'BrokerMessageListener\] Acknowledging runner request|JobDispatcher\] Job request [0-9]+ for plan .* received|JobDispatcher\] finish job request for job|Runner\] Caught exception from acquiring job' "$log" 2>/dev/null | tail -1)"
  case "$last" in
    *'Acknowledging runner request'*|*' received.'*) ;;
    *) return 1 ;;
  esac
  at="$(printf '%s\n' "$last" | sed -nE 's/^\[([0-9-]+ [0-9:]+)Z .*/\1/p')"
  at="$(date -j -u -f '%Y-%m-%d %H:%M:%S' "$at" +%s 2>/dev/null)" || return 1
  now="$(date -u +%s)"
  [ $((now - at)) -lt "$FLEET_ACCEPTED_JOB_S" ]
}

stop_idle_runner() {
  local dir="$1" listeners stopper
  runner_has_worker "$dir" && return 1

  listeners="$(pgrep -a -f "$dir/bin(\.[^/]+)?/Runner\.Listener" 2>/dev/null | tr '\n' ' ')"
  if [ -z "$listeners" ]; then
    (cd "$dir" && ./svc.sh stop >/dev/null 2>&1)
    return 0
  fi

  # Never leave a listener frozen, however this script ends.
  # shellcheck disable=SC2064,SC2086  # expanded now; a list of PIDs
  trap "kill -CONT $listeners 2>/dev/null" EXIT
  # shellcheck disable=SC2086
  kill -STOP $listeners 2>/dev/null

  if runner_has_worker "$dir" || runner_accepted_job "$dir"; then
    # shellcheck disable=SC2086
    kill -CONT $listeners 2>/dev/null
    trap - EXIT
    return 1
  fi

  # svc.sh waits for the service to exit, which a frozen listener cannot do, so
  # it runs beside the thaw. A second is ample for launchd to send the signal.
  (cd "$dir" && ./svc.sh stop >/dev/null 2>&1) &
  stopper=$!
  sleep 1
  # shellcheck disable=SC2086
  kill -CONT $listeners 2>/dev/null
  trap - EXIT
  wait "$stopper" 2>/dev/null
  return 0
}
