# actions-runners (taylab-studio/actions-runners)

Scripts and a dashboard that register, supervise and observe many self-hosted GitHub Actions runners on a few Macs, with a Cockpit app and CLI. See `README.md`, `docs/` and `CONTRIBUTING.md`.

## Build and test
- `cd dashboard && npm test`
- `scripts/test-drain.sh && scripts/test-ephemeral.sh`; `shellcheck *.sh`; `scripts/check-docs.sh`
- `scripts/release-check.sh` before every commit (`--offline` without `gh`).

## PR rules
- Branch from `main`. Add a `CHANGELOG.md` entry under `[Unreleased]` for a change in behavior.
- Document a new environment variable in `docs/configuration.md` and `fleet.env.example`.
- `.gitignore` is a deny-by-default allowlist: un-ignore a new file on purpose.

## Never
- Commit anything host-specific: a username, host name, serial number, owner or repository name. Derive it or read it from `fleet.env`.
- Use a self-hosted runner: this repo is public, and CI stays on GitHub's machines.
- Add a runtime dependency without a concrete reliability reason.
- Tag a release without the owner's go.
