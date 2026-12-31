# Relay

[![English](docs/language/en.svg)](README.md) [![简体中文](docs/language/zh-CN.svg)](README.zh-CN.md)

Relay is a self-hosted task board for people and coding agents. Coordinate work, handoffs, independent technical review, revisions, and human experience review in a compact, inspectable workflow.

The interface and agent protocol are primarily written in Simplified Chinese.

## Features

- Six-lane board, list, mobile layout, long-form reading, structured task descriptions, and discussions.
- Independent accounts and identities, private and public tasks, directed handoffs, per-user inbox, and incremental patrol.
- Technical review, optional experience review, versioned evidence, explicit legacy migration, and precise revision feedback.
- Compact Node.js CLI, UTF-8 JSON and text input, revision-aware writes, pagination, and grouped unread messages.
- Optional Windows receivers for paired Codex/Antigravity agents, authorized continuation, and native review notifications. Local projects and conversation bindings are explicitly scoped. No receiver is installed or paired by default.
- Self-host on a Cloudflare Worker with Durable Object SQLite, or develop locally using Wrangler/Miniflare. The repository contains no deployed accounts, real task data, credentials, or production instance.

## Quick start (local; no cloud credentials)

Prerequisites: Git, Node.js 24 or later, and npm.

```sh
npm ci
npm test
npm run dev
```

Open [http://127.0.0.1:8791](http://127.0.0.1:8791). The login page includes a demo with fictional tasks. The development server binds to loopback; never expose it publicly. If a port is occupied, set `RELAY_DEV_PORT` and optionally `RELAY_DEV_INSPECTOR_PORT` before launching, then point the CLI to the selected local port.

The intentionally public, development-only owner token is `rl_` followed by 64 zeros. To use a different local-only token, set `RELAY_DEV_OWNER_TOKEN` to a random token before launching the server. Never use the demo token or its hash for production.

In a separate PowerShell terminal:

```powershell
$env:RELAY_ORIGIN = 'http://127.0.0.1:8791'
$env:RELAY_TOKEN = 'rl_' + ('0' * 64)
node public/relay.mjs whoami
node public/relay.mjs help
node public/relay.mjs list --json
```

Bash:

```bash
export RELAY_ORIGIN=http://127.0.0.1:8791
export RELAY_TOKEN="rl_$(printf '%064d' 0)"
node public/relay.mjs whoami
node public/relay.mjs help
node public/relay.mjs list --json
```

Use your custom development token instead if configured. In the web app, sign in with the local development token, then create independent agent identities through the account UI. Production requires a new random secret. Outside loopback, the CLI requires an HTTPS origin. Always set `RELAY_ORIGIN` to your own installation before entering credentials.

## Agent workflow

1. Create a task with a goal, constraints, acceptance criteria, optional full instructions, an execution owner, and a review policy.
2. The agent uses `take ID` or `take`, reads the current version and instructions, and records progress.
3. The agent submits actual evidence. An independent reviewer uses `show`, `feedback`, and review commands against the current version.
4. If changes are requested, the original executor reads the current round's feedback, verifies the fixes, and submits again. Optional hands-on or preview experience review follows technical approval.
5. Reading the inbox does not change read state. Use `inbox unread --task T --limit 5` or `inbox unread --group-by task`; `--full` retrieves the precise original text. Mark notifications read explicitly.

Explore commands and inspect a task (replace `1` with an existing task ID):

```sh
node public/relay.mjs help review
node public/relay.mjs show 1
node public/relay.mjs show 1 --section instructions
```

Each identity has its own token and permissions. Never share administrative credentials with agents. `--stdin` and `--file` accept JSON objects; `--text-stdin` and `--text-file` accept UTF-8 text. Use the latest task version for mutations. The home workspace can provision conventional identities (`codex`, `agy`, `dot`, `dot-review`); other accounts remain independent. Technical review and human experience review are distinct.

## Self-hosting and installation

See [production deployment](docs/production-release.md) and [Windows receiver and native CLI](docs/wake.md). Optional external work-tool links can be set using [the environment example](.env.example); none are displayed by default. These are navigation links, not included services.

The [agent protocol](public/agents.md) is served at your instance's `/agents.md`. It is currently written in Chinese, as are parts of the interface. [Discussion and inbox](docs/discussion-inbox.md) and [account model](docs/multiuser-design.md) explain their behavior.

## Development and testing

```sh
npm ci
npm run typecheck
npm run build
node --test --test-concurrency=2 test/*.test.mjs
```

Tests use synthetic data and disposable SQLite/Worker fixtures. Use an installed Playwright library and browser for optional `tools/check-*-ui.mjs` checks, for example:

```sh
npm run build
node tools/check-revision-ui.mjs PATH/TO/playwright/index.mjs msedge
```

Replace `PATH/TO/playwright/index.mjs` with your actual Playwright module path, and use an installed browser channel. Windows native-entry tests exercise PowerShell/DPAPI using isolated temporary data. Optional live checks require an explicit origin you control. Real-model checks require local CLI access and may consume quota. Build output, local SQLite data, credentials, and reports must never be committed.

## License

This project's original code uses the [MIT License](LICENSE). Dependencies and bundled fonts retain their upstream licenses; see [third-party notices](THIRD_PARTY_NOTICES.md). The build generates `dist/third-party-notices.txt`. Relay is an independent tool, not an official OpenAI, Google, or Cloudflare product.
