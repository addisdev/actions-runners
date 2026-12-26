# GitHub App

Every token of one GitHub login shares one allowance: 5,000 calls an hour. The dashboard reads GitHub all day, so on a login that people and agents also use, it takes calls from them. A GitHub App has an allowance of its own: 5,000 an hour, plus 50 for each repository past 20, up to 12,500.

Without an App, nothing changes: the dashboard uses `gh`'s login, and keeps to `FLEET_GITHUB_SHARE` of its allowance.

## Set it up

On the coordinator:

```sh
node dashboard/scripts/github-app-setup.mjs --name "My CI dashboard" --hook-url https://hooks.example.com/github
```

It serves one page on `127.0.0.1:8899`. To open it from another Mac, forward the port first: `ssh -L 8899:127.0.0.1:8899 <coordinator>`. Press **Open GitHub**, then **Create GitHub App**, then **Install** with **All repositories**. The key goes from GitHub to `~/.config/fleet/github-app/key.pem` on the coordinator, readable by you alone, and is never printed.

The script ends with two lines for `fleet.env`. Add them, then run `dashboard/fleetctl.sh install`.

`--hook-url` is where GitHub will send events. Nothing has to answer there yet: without a door the dashboard polls.

## Check it

`collector.tokenSource` in `/api/state` reads `app`, and `api.limit` is above 5,000 with more than 20 repositories.

## Events instead of polling

The fast loop asks every repository the same questions every few seconds. An App can be told instead: GitHub sends an event when a run or a job starts, moves or ends. With events on, the loop asks about a repository in full every 5 to 10 minutes, about its runners every 2 and about a running job's steps every 5, and a change shows within about 5 seconds.

1. Give the door a public https address that leads to `127.0.0.1:7879` on the coordinator, for example with a Cloudflare Tunnel. Only the door is behind it, never the dashboard.
2. Set the same address as the App's webhook URL. With `--hook-url`, the setup script did that already.
3. In `fleet.env`, set `FLEET_HOOK_URL` and `FLEET_HOOK_SECRET_FILE` (the setup script wrote `~/.config/fleet/github-app/webhook-secret`), then run `dashboard/fleetctl.sh install`.

The door is a small process of its own (`dashboard/hook-door.mjs`). It answers only signed requests on its one path, and hands them to the dashboard, which checks the signature again. Every minute it calls its own public address. When that has not worked for 3 minutes, the dashboard polls as it does without events, and asks about everything once when the door is back. GitHub does not send a lost event again; the full question corrects for those.

That call proves only that the door can be reached. A webhook that is switched off, has another secret or is blocked on the way looks the same from here. So events are used only once one has really arrived, and every full answer is checked against them. When changes show up that no event told of, more than the odd lost one, the dashboard polls for at least 15 minutes and until events arrive again; `collector.events.doubts` counts these, and the log says so.

A repository the App is not installed on is always polled. So is one whose runner folder still has the name the repository had before it was renamed.

`collector.events` in `/api/state` says whether events are in use (`healthy`), since when, and how many came. The door's log is `dashboard/logs/hook-door.log`.

To see what more repositories or more CI would cost, with and without events, run `node dashboard/scripts/rehearse-growth.mjs --repos 60 --jobs 600 --times 4`. It plays an hour against a pretend GitHub and sends nothing.

## How many more repositories fit

Each repository the dashboard follows costs calls, so the allowance limits how many there can be. The dashboard keeps
how full each hour of the last day got (`state/github-hours.json`) and writes the answer to `state/checks.json` every
ten minutes, as the `github-room` check: how many more repositories fit at today's calls for each before the busiest
hour would reach 60%. It counts the 50 calls an hour GitHub adds for each new repository, up to 12,500. The check turns to a
warning when fewer than 20 fit, and to a failure when an hour ran out. It is an estimate from the average repository
(`dashboard/lib/room.js`); one with a lot of CI costs more.

## What the App may do

Read code, checks, statuses, pull requests and runner lists; re-run, cancel and start Actions runs. It cannot push, merge, or register a runner.

## What stays on the login

- Billing: GitHub shows it to a person, not to an App.
- One kind of call on one repository, for an hour, after the App is refused it for want of permission, such as a runner's registration token.
- A private repository the App is not installed on, for an hour at a time.
- Everything, for five minutes at a time, while the App cannot be used: no token can be had, GitHub refuses a new one, or the installation is suspended.

The log says each of these once. A call the App made too fast is not one of them: it waits, as the login would.

## Take it away

Remove the `FLEET_GITHUB_APP_*` lines from `fleet.env` and run `dashboard/fleetctl.sh install`. To delete the App: github.com/settings/apps, the App, Advanced, Delete GitHub App; then delete the key's folder.
