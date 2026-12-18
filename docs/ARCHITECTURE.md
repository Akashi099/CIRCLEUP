# CircleUp Architecture Map

This document is a contributor-facing map of **where state lives and who owns it** across the CircleUp monorepo. It is intentionally concise: it tells you which package is authoritative for a given piece of data, which packages derive or present it, and where the tests for each layer live.

For operational procedures, deployment steps, and incident response, see the runbook and the other references linked at the bottom of this page. This document does not duplicate them.

---

## 1. Repository layout at a glance

```
circleup/
├── contracts/        # Solidity sources, deployment + upgrade scripts, contract tests
├── sdk/              # TypeScript client: ABIs, typed contract wrappers, tx builders
├── indexer/          # Event ingestion + derived read models (projections)
├── app/              # Next.js frontend: routes, hooks, UI state, wallet integration
├── scripts/          # Repo-level deployment / migration / seeding scripts
└── docs/             # This map + reliability, security, contract, and runbook references
```

> **Rule of thumb:** if two layers disagree, the layer further left in the diagram below wins. `contracts` is the only source of truth for on-chain state; everything to its right is a cache, a projection, or a view.

```
┌──────────────┐   events    ┌──────────────┐   HTTP/JSON   ┌──────────────┐
│  contracts   │ ──────────▶ │   indexer    │ ────────────▶ │     app      │
│ (authoritative│            │  (derived)   │               │ (presentation│
│  on-chain)   │ ◀────────── │              │               │  + UI state) │
└──────┬───────┘   tx calls  └──────────────┘               └──────┬───────┘
       │                                                          │
       │  ABIs + typed wrappers                                  │
       └──────────────────────────── sdk ─────────────────────────┘
```

---

## 2. Data ownership matrix

| Data / operation | Owning package | Source-of-truth status | Public interface | Tests |
| --- | --- | --- | --- | --- |
| Circle membership, roles, balances, proposal state | `contracts/` | **Authoritative** (on-chain) | Solidity ABI exported to `sdk/` | `contracts/test/` |
| Contract deployment addresses & chain config | `contracts/` + `scripts/` | **Authoritative** (per-network config) | `contracts/deployments/*.json`, `scripts/deploy.*` | `contracts/test/`, `scripts/test/` |
| Transaction construction (calldata, gas, nonce, retries) | `sdk/` | Derived — builds calls against authoritative ABI | `sdk/src/client.ts`, `sdk/src/contracts/*` | `sdk/test/` |
| Event ingestion & reorg handling | `indexer/` | Derived — replays chain events | `indexer/src/ingest/*` | `indexer/test/` |
| Read models / projections (lists, aggregates, search) | `indexer/` | **Derived** — rebuildable from chain | `indexer/src/api/*` (HTTP/JSON) | `indexer/test/` |
| Server-side data fetching & caching | `app/` | Derived — cache of indexer + chain reads | `app/src/lib/data/*` | `app/test/` |
| Wallet connection, signing prompts | `app/` | Presentation — delegates signing to wallet | `app/src/hooks/useWallet.ts` | `app/test/` |
| UI state (forms, optimistic updates, modals, filters) | `app/` | **Presentation only** — never authoritative | `app/src/state/*` | `app/test/` |
| User-visible formatting (amounts, dates, addresses) | `app/` | Presentation | `app/src/lib/format/*` | `app/test/` |

**Invariants to preserve when changing shared behavior:**

1. Never treat an indexer projection or UI cache as authoritative. If a value matters for correctness (balances, permissions, proposal outcome), re-read it from `contracts/` via `sdk/`.
2. Optimistic UI updates in `app/` must be reconciled against the chain response; they are not a source of truth.
3. `indexer/` projections must be fully rebuildable from `contracts/` events. If a projection cannot be rebuilt, it is a bug.
4. `sdk/` must not encode business rules that belong in `contracts/`; it constructs and submits calls, it does not decide outcomes.

---

## 3. Write flow (end to end)

Example: a member creates a proposal.

```
app (form submit)
  └─▶ app/src/hooks/useCreateProposal.ts        # UI state: pending, optimistic entry
        └─▶ sdk/src/contracts/proposals.ts      # builds calldata from ABI, estimates gas
              └─▶ wallet (sign + send)          # user authorizes; app never holds keys
                    └─▶ contracts/Proposals.sol # AUTHORITATIVE: validates + stores state
                          └─▶ emits ProposalCreated
                                └─▶ indexer/src/ingest/proposals.ts  # DERIVED: updates projection
                                      └─▶ app refetches read model, reconciles optimistic entry
```

- **Authoritative step:** the transaction mined in `contracts/`. Until it is mined, the proposal does not exist.
- **Derived steps:** the indexer projection and the app's optimistic entry. Both are discarded/replaced on reconciliation.
- **Where to change things:** validation rules → `contracts/`; calldata/gas/retry → `sdk/`; projection shape → `indexer/`; form/optimistic UX → `app/`.

---

## 4. Read flow (end to end)

Example: a member views the proposal list.

```
app/src/lib/data/proposals.ts        # server-side fetch + cache
  └─▶ indexer/src/api/proposals.ts   # DERIVED read model (fast, paginated, aggregated)
        └─▶ indexer/src/ingest/*     # built from contracts/ events
              └─▶ contracts/         # AUTHORITATIVE origin of every field

On detail view / before any state-changing action:
app ─▶ sdk ─▶ contracts (direct read)   # AUTHORITATIVE re-check
```

- **List/aggregate views** read from the indexer projection for speed. This is derived state.
- **Detail views and pre-transaction checks** read directly from `contracts/` via `sdk/`. This is authoritative.
- If the indexer is stale or down, the app must still be able to fall back to direct chain reads for correctness-critical values.

---

## 5. Package responsibilities, interfaces, and tests

| Package | Responsibility | Key public interfaces | Test location |
| --- | --- | --- | --- |
| `contracts/` | Authoritative on-chain state, access control, business rules | Solidity ABIs; deployment artifacts in `contracts/deployments/` | `contracts/test/` |
| `sdk/` | Typed contract wrappers, transaction construction, chain reads | `sdk/src/client.ts`, `sdk/src/contracts/*`, exported types | `sdk/test/` |
| `indexer/` | Event ingestion, reorg handling, derived read models | HTTP/JSON API in `indexer/src/api/*` | `indexer/test/` |
| `app/` | Routing, data fetching/caching, wallet integration, UI state, presentation | React hooks in `app/src/hooks/*`, route handlers in `app/src/app/*` | `app/test/` |
| `scripts/` | Deployment, migration, seeding, repo-level automation | CLI entry points in `scripts/*` | `scripts/test/` |

---

## 6. Related references

Do not copy guidance from these documents — link to them:

- **Reliability & operations runbook:** [`docs/RUNBOOK.md`](./RUNBOOK.md) — deployment, rollback, incident response, indexer rebuild procedures.
- **Security model & threat notes:** [`docs/SECURITY.md`](./SECURITY.md) — key handling, access control assumptions, audit scope.
- **Contract reference:** [`docs/CONTRACTS.md`](./CONTRACTS.md) — contract-by-contract state, events, and upgrade notes.
- **Contributing guide:** [`CONTRIBUTING.md`](../CONTRIBUTING.md) — local setup, branch/PR conventions, test commands.

If a link above does not resolve, treat it as a bug in this map and fix it in the same PR that moved the file.

---

## 7. Keeping this map navigable

Files move. To keep this document accurate:

1. **PR checklist item:** if your change adds, renames, or moves a package, entry point, or test directory, update the tables in sections 2 and 5 in the same PR.
2. **CI link check:** a link-check job runs on every PR and fails if any relative link in `docs/` does not resolve. See `.github/workflows/docs-link-check.yml`.
3. **Ownership drift:** if you change which layer owns a piece of data (for example, moving a projection from `app/` to `indexer/`), update section 2 and note the change in the PR description.

When in doubt about ownership, follow the rule of thumb in section 1: `contracts/` is authoritative, everything else is derived or presentational.