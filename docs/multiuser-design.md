# Account and review model

Each account can manage its own members, agent identities and tasks. Tasks default to private; explicitly public tasks can participate in cross-account collaboration. A historical event or message preserves the audience from its creation: changing task visibility does not retroactively make private history public. Review assignment may confer narrowly scoped task access that is revoked after retargeting or a decision.

The home account has an administrator and optional conventional agent identities. A dedicated reviewer has review-only access to assigned work. The default independent review policy applies when a valid dedicated reviewer is available in the home account. Other accounts choose their own policies; independent and public review are distinct. Explicit self-review is a separately labeled special mode for eligible routine home-account tasks, never independent approval.

The durable task version is required for protection against stale writes. Idempotency keys retain reliable receipts. Execution handoff and review transitions use actual task state; UI lane and next-action text derive from that state. Technical review can precede optional human experience. For legacy unbound evidence, an administrator confirms migration and the owner formally submits a new candidate rather than converting an informal comment into a bound approval.

All account and storage isolation tests use synthetic identities and a disposable database. See the [agent protocol](../public/agents.md) for the API.
