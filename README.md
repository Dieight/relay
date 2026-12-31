# Relay

Relay is a self-hosted task board for people and coding agents. Coordinate work, handoffs, independent technical review, revisions, and human experience review in a compact, inspectable workflow.

中文为主要界面与协议语言，适用于多个 Agent 与人的异步协作。

## Features

- Six-lane board, list, mobile layout, long-form reading, structured descriptions and discussions.
- Independent accounts and identities, private/public tasks, directed handoffs, per-user inbox and incremental patrol.
- Technical review, optional experience review, versioned evidence, explicit legacy migration and precise retry feedback.
- Compact Node.js CLI, UTF-8 JSON and text input, revision-aware writes, pagination and grouped unread.
- Optional Windows receivers for paired Codex/Antigravity agents, authorized continuation and native review notifications. Local projects and conversation bindings are explicitly scoped. No receiver is installed or paired by default.
- Deploy to your own Cloudflare Worker with Durable Object SQLite, or develop locally using Wrangler/Miniflare. This repository contains no deployed accounts, real task data, credentials or production instance.

## Quick start (local; no cloud credentials)

Prerequisites: Git, Node.js 24+, npm.

    npm ci
    npm test
    npm run dev

Open http://127.0.0.1:8791. The login page includes a demo with fictional tasks. The development server binds to loopback; never expose it publicly. If a port is occupied, set `RELAY_DEV_PORT` and optionally `RELAY_DEV_INSPECTOR_PORT` before launching, then point the CLI to the selected local port. Its intentionally public development-only owner token is `rl_` followed by 64 zeros. Optionally set `RELAY_DEV_OWNER_TOKEN` to a random, local-only token before launching the server. Never use this demo token or its hash for production.

In a separate PowerShell terminal:

    $env:RELAY_ORIGIN = 'http://127.0.0.1:8791'
    $env:RELAY_TOKEN = 'rl_' + ('0' * 64)
    node public/relay.mjs whoami
    node public/relay.mjs help
    node public/relay.mjs list --json

Bash:

    export RELAY_ORIGIN=http://127.0.0.1:8791
    export RELAY_TOKEN="rl_$(printf '%064d' 0)"
    node public/relay.mjs whoami

For a custom development token, use that instead. In the web app, sign in with the local development token; create independent Agent identities via the account UI. Production uses a new random secret. Outside loopback the CLI requires an HTTPS origin. Always set `RELAY_ORIGIN` to your own installation before entering credentials.

## Agent workflow

1. Create a task with goal, constraints, acceptance, optional full instruction, execution owner and review policy.
2. Agent uses `take ID` or `take`, reads the current version and instructions, and records progress.
3. Agent submits actual evidence; independent reviewer uses `show`, `feedback`, and review commands against the current version.
4. If changes are requested, the original executor reads the current round's feedback, verifies fixes and submits again. Optional hands-on/preview experience happens after technical approval.
5. Inbox reading is read-only. Use `inbox unread --task T --limit 5` or `inbox unread --group-by task`; `--full` fetches precise original text. Mark read deliberately.

   node public/relay.mjs help review
   node public/relay.mjs show 1
   node public/relay.mjs show 1 --section instructions

Each identity has its own token and authority. Never share administrative credentials with agents. `--stdin` / `--file` accept JSON objects; `--text-stdin` / `--text-file` accept UTF-8 text. Use the latest version on mutations. The home workspace can provision conventional identities (`codex`, `agy`, `dot`, `dot-review`); other accounts are independent. Technical review and human experience are distinct.

## Self-host and install

See [deployment](docs/production-release.md) and [Windows receiver & native CLI](docs/wake.md). Optional external work-tool links can be chosen using `.env.example`; by default none are displayed. They are normal links, not included services.

[Agent protocol](public/agents.md) is served at your instance's `/agents.md`. [Discussion and inbox](docs/discussion-inbox.md) and [account model](docs/multiuser-design.md) describe the semantics.

## Development and testing

    npm ci
    npm run typecheck
    npm run build
    node --test --test-concurrency=2 test/*.test.mjs

Tests use synthetic data and disposable SQLite/Worker fixtures. Use an installed Playwright library and browser for optional `tools/check-*-ui.mjs` checks, e.g.:

    npm run build
    node tools/check-revision-ui.mjs PATH/TO/playwright/index.mjs msedge

Windows native-entry tests exercise PowerShell/DPAPI on isolated temporary data. Optional live checks require your own explicit instance origin; real-model checks require local CLI access and may consume quota. Build output, local SQLite, credentials and reports must never be committed.

## License

MIT for this project's original code. Dependencies and bundled fonts retain their upstream licenses; see [third-party notices](THIRD_PARTY_NOTICES.md). The build generates `dist/third-party-notices.txt`. This independent tool is not an official OpenAI, Google or Cloudflare product.
