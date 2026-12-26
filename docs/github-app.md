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

`--hook-url` is where GitHub will send events. Nothing has to answer there yet: the dashboard does not need the events.

## Check it

`collector.tokenSource` in `/api/state` reads `app`, and `api.limit` is above 5,000 with more than 20 repositories.

## What the App may do

Read code, checks, statuses, pull requests and runner lists; re-run, cancel and start Actions runs. It cannot push, merge, or register a runner.

## What stays on the login

- Billing: GitHub shows it to a person, not to an App.
- Anything the App is refused for want of permission, such as a runner's registration token. The log names it once an hour.
- Everything, for five minutes at a time, while the App's token cannot be had. The log says why.

## Take it away

Remove the `FLEET_GITHUB_APP_*` lines from `fleet.env` and run `dashboard/fleetctl.sh install`. To delete the App: github.com/settings/apps, the App, Advanced, Delete GitHub App; then delete the key's folder.
