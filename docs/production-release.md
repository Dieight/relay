# Self-hosted production deployment

Relay is a Cloudflare Worker with a Durable Object class named RelayBoard and SQLite storage. Choose your own DNS zone and custom hostname. Never share administrator tokens, copy someone else's cloud configuration, or deploy the example hostname.

## Initial setup

1. Clone into a clean Git checkout, run `npm ci`, `npm test` and `npm run build`.
2. In `wrangler.jsonc`, replace the example Worker name if needed, replace the placeholder custom-domain route with your hostname, and set `vars.RELAY_HOST` to the same hostname. Keep HTTPS, the BOARD binding, and the migration tag. Commit the configured file in a **private operational clone**.
3. Authenticate Wrangler to your own Cloudflare account. Generate a random owner token (32 bytes, prefixed `rl_`) and retain it in a password manager. The Worker needs only the SHA-256 digest as its `OWNER_HASH` secret. Do not set either value in tracked files. On Windows, set `RELAY_ORIGIN` to the configured HTTPS origin and run `npm run setup:owner` for instance-specific DPAPI provisioning; it outputs only the hash.
4. In a fresh, empty deployment, use the authorized Wrangler workflow to set that secret and deploy the committed build. For example, `npx wrangler secret put OWNER_HASH` takes the digest interactively and `npx wrangler deploy` uploads the first deployment. Use your own account with the required limited permissions.
5. Set `RELAY_ORIGIN` to your HTTPS origin in the CLI and supply the administrator token via a secure environment. Run `node public/relay.mjs whoami`; it should return admin. Sign in or create individual Agent tokens in the account UI. Never distribute admin credentials.

On non-Windows systems, the one-time token and digest can be generated locally using built-in Node crypto:

    node --input-type=module -e "import {randomBytes,createHash} from 'node:crypto';const t='rl_'+randomBytes(32).toString('hex'); console.log('Store offline:',t);console.log('OWNER_HASH:',createHash('sha256').update(t).digest('hex'))"

Do not record this output in CI, logs or public discussions. Initial deployment must use a fresh origin and a newly generated token; do not use the development token.

## Optional guarded release coordinator (Windows)

After initial bootstrap, use the fixed release coordinator to avoid concurrent deployments and preserve source/remote-version correspondence. Set `RELAY_ZONE` to your own explicit DNS zone, and run `node tools/release/install.mjs` from an already reviewed clean checkout. It pins the Git repo, Worker name, hostname and zone in a local policy. Use only the coordinator's designated private CLI and safe secret injection for its Cloudflare API token. Local lock and receipt files stay outside the repository.

    $release = "$env:LOCALAPPDATA\RelayWorkspace\Release\relay-release.cmd"
    & $release status
    & $release live
    & $release adopt --commit COMMIT --deployment DEPLOYMENT_UUID --version VERSION_UUID --baseline-dist PATH
    & $release plan --commit COMMIT --deployment DEPLOYMENT_UUID --version VERSION_UUID
    & $release rehearse --commit COMMIT --deployment DEPLOYMENT_UUID --version VERSION_UUID
    & $release publish --commit COMMIT --deployment DEPLOYMENT_UUID --version VERSION_UUID

Use full immutable IDs from the actual current deployment. Adoption requires matching assets and admin access. Rehearsal builds/tests in an isolated worktree and dry-runs without credentials in build processes. Publication verifies the current 100%-active Worker, the attempt tag, asset hashes and admin access; it refuses unrelated or older Git commits. Preserve the original receipt and data backups.

If a publish becomes pending, do not upload again. After verifying the active remote IDs and assets, use `reconcile --disposition published|unchanged --deployment DEPLOYMENT_UUID --version VERSION_UUID` through the same coordinator. An unknown deployment or mismatched assets must be investigated. Do not edit the receipt or bypass the guard. Reverting production requires an explicitly approved forward revert commit and data-compatibility checks; avoid overwriting newer database state.

The coordinator is an operational serialization tool, not a Cloudflare platform-side atomic lock. Keep production credentials confined to an authorized publisher and make ordinary developers use separate identities. For setup behavior see the [Cloudflare Workers documentation](https://developers.cloudflare.com/workers/) and [Durable Object SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).

## Privacy and production state

This public repository contains no instance-specific database, account data, environment secrets or release records. Exclude local state from version control and back it up privately. Inspect the application-specific permissions and provider limits before enabling optional receivers. Keep account-specific data separate by default; public task visibility is an explicit action.
