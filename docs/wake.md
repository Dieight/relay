# Windows native CLI and local receiver

The board and generic Node.js CLI work without a receiver. Optional Windows native commands add instance-specific DPAPI credentials, host-side binding, authorized local continuation and native review notifications. The implementation supports locally installed Codex and Antigravity CLI adapters; no provider product, token or executable is bundled. Versions and available native session interfaces can vary. Unknown session formats and unavailable adapters fail closed.

## Setup

1. Set `RELAY_ORIGIN` to your own exact HTTPS origin (HTTP is allowed only on loopback for development). Use a persistent user environment value for this installation. All credentials and receiver state are isolated by origin using hashed instance directories under `%LOCALAPPDATA%\RelayWorkspace\instances`. Do not reuse the same tokens across installations.
2. Provision admin with `npm run setup:owner` before initializing production. Match the displayed OWNER_HASH on your own Worker.
3. After the Worker is active, run `npm run setup:agents` and `npm run setup:reviewer`. Existing mismatched identities stop rather than rotate. Every actor has an independent credential.
4. From a reviewed, clean Git commit run `node tools/install-wake.mjs --check`, then `node tools/install-wake.mjs`. The managed PowerShell and CMD entries refuse to overwrite an unrelated command. The installer retains a local entry rollback receipt. Ensure the npm global bin directory is on PATH.

   codex-task whoami
   agy-task whoami
   dot-task whoami
   dot-review-task whoami
   task-board open

The generic `node public/relay.mjs` is platform-independent; supply a secure environment token. Native `.ps1` commands preserve multi-line input via a UTF-8 envelope. Legacy `.cmd` intentionally rejects unsafe direct free-text flags; use a JSON or text file instead.

## Pair and start (opt-in)

Pair only a local agent you intend to receive work. The receiver verifies its independently issued credential, task scope and local authorization before accepting a wake.

    codex-task wake-pair
    agy-task wake-pair
    relay-wake start
    relay-wake status
    relay-wake stop

Native Windows review notifications are separate:

    relay-wake notify-on
    relay-wake status
    relay-wake notify-off

Stop an idle receiver before a managed upgrade, then restart. Do not interrupt an in-progress task. Logs are redacted state transitions, not conversation contents. A pairing alone does not grant permission to edit a project or control a session. Local setup must be explicitly authorized; remote prompts cannot select an executable or arbitrary shell command.

## Task and session lifecycle

- Temporary calls use isolated context. Persistent mode retains a scoped conversation for the same task and role.
- Bound mode is available only for a specific locally selected project and existing known session. `take` may register the current confirmed session. An administrator can use the documented explicit session binding workflow (see `relay-wake help`). Unknown or busy sessions stop; do not infer session IDs from recency.
- For an explicitly selected project directory set `RELAY_PROJECTS_ROOT` if you want its parent excluded from bindings. The binding still selects one specific project under your authorization.
- A review return can request the exact bound continuation only when the active owner, round, scope and authorization match. Repeated returns use bounded grants. Never retry unknown completion blindly; inspect the receipt.
- Review feedback remains in Relay. The wake message carries only concise context; the agent reads the authorized result with `feedback T`. This is not the same as forcing real-time injection into a desktop application's existing UI.
- Optional native notification content is generated locally from a validated state and task ID, with a link to the configured instance. Notification settings stay under the user's control.

Run `relay-wake help`, `agy-task help wake` and [protocol](../public/agents.md) for exact commands and current role requirements.
