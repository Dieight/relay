# Contributing

Use a clean checkout and synthetic data. Run `npm ci`, `npm run build`, and `node --test --test-concurrency=2 test/*.test.mjs`. For changes to the board and state machine, use the relevant isolated browser check. Never include real account records, task text, screenshots containing private activity, credential files, provider conversation IDs, or personal deployment records in contributions.

Keep role checks on the server, explicit version checks, visible history and read-state semantics intact. Optional native receiver changes must preserve explicit pairing and local project selection. New tests should be reproducible without model calls or cloud credentials.

By contributing original code, you agree that the contribution is made under this repository's MIT license. Upstream material must retain its own required attribution and licensing.
