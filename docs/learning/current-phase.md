# Current phase: P10.7 — app-level write idempotency

_Read at session start. Chosen by the owner 2026-12-13 (P10 open item 1, `phases.md` → Phase 10 "Open at closure"; P10.6 d: one retried PATCH = 3 commits + 3 outbox events while the client got 504). P13 Angular UI closed with open items 2026-12-12 (owner; `phases.md` → Phase 13, `docs/progress/ui.md`)._

Owner order (2026-12-12): P12 Auth → P13 Angular UI → **selected open items** (now: P10.7) → all live drills at the very end.

## Decisions (owner-approved 2026-12-13)

- **Storage:** PostgreSQL table `idempotency_keys`, written in the **same transaction** as the movie write (Redis rejected: not atomic with the commit — a crash between commit and `SET` = duplicate).
- **Concurrency: key-first.** `INSERT ... ON CONFLICT DO NOTHING` is the first statement of the write transaction; a concurrent duplicate waits on the unique index until the first commits/rolls back, then sees the committed row → replay. No committed `pending` state (needed only when side effects live outside the transaction; ours are all in one PG transaction). Waiting is bounded by the existing `lock_timeout` (500 ms) → 503 `RESOURCE_LOCKED` + `Retry-After` — **hypothesis** that `lock_timeout` covers the unique-conflict wait; prove with an integration test.
- **Header:** `Idempotency-Key`, **optional** (no contract break for UI/k6/tests), 1–255 chars, restricted charset; invalid → 400.
- **Scope:** `(user_id, key)`; request hash = sha256(method + route template + `:id` + validated body + `If-Match`). Same key + different hash → 422 `IDEMPOTENCY_KEY_REUSED`.
- **Stored outcome:** 2xx only (status, body, `ETag`/`Location`); replay adds `Idempotent-Replayed: true`. 404/412 are not stored (they write nothing; re-execution is safe).
- **Routes:** `POST /v1/movies`, `PATCH /v1/movies/:id`, `DELETE /v1/movies/:id`. Out: review POST (semantic dedupe per version), `rag/answer`, `agent/ask` (no writes).
- **TTL:** `expires_at` = created + 24 h; batched cleanup in the worker (pattern of `session-cleanup`).
- **Out of scope:** cancelling a write when the caller disconnects; Envoy retries on `default` stay off (a request without a key still duplicates; the client retries, not the edge).

## Steps

- [x] **a. Migration** (approved 2026-12-13): `migrations/1797148785506_idempotency_keys.sql` (SQL reviewed by the owner before the file was written). Applied to the app DB by the owner 2026-12-13.
- [x] **b. App** (2026-12-13, `0354e3e`): `src/modules/idempotency/` (`runIdempotent`, `idempotency-http.ts`), `movies.responses.ts`, repository writes take an optional `client`, metric `idempotency_requests_total{route,outcome}`, `resetState` truncates `idempotency_keys`. Details + failure modes: `docs/progress/kubernetes.md` → P10.7. Assistant: `tsc`, `idempotency.test.ts` 24/24. Route tests: first owner run 1 failure (Cyrillic header refused by Node's HTTP client → test uses `café`); **re-run not reported**.
- [x] **c. Integration tests** (`idempotency.int.test.ts`; `npm run test:integration` passed, owner 2026-12-13, count not recorded) — incl. `lock_timeout` bounds the unique-conflict wait (`55P03`).
- [x] **d. Retention** (2026-12-13): `src/workers/idempotency-cleanup.ts` in the worker's retention loop (pattern of `session-cleanup.ts`), metrics `idempotency_keys_cleanup_{deleted,runs}_total`; details + races: `kubernetes.md` → P10.7. Assistant: `tsc`, unit tests; `idempotency-cleanup.int.test.ts` **not run yet (owner)**.
- [ ] **e. Docs:** done — `kubernetes.md` → P10.7 + P10.6 table/open line, `implementation-status.md`, CLAUDE.md "Current state" line (2026-12-13); **open** — `phases.md` → Phase 10 open item 1 at P10.7 closure.
- [ ] **f. (optional, owner to decide later)** UI sends a key on create/edit and retries with the same key.
- [ ] **g. Drill (owner, live; at the end with the other drills):** P10.6 d with a key → 1 commit + replays; an edge retry racing an in-flight write → 503.

**Next task:** owner runs `idempotency-cleanup.int.test.ts`; then CLAUDE.md line ("no retention yet" → cleanup) and P10.7 closure (move to `phases.md` → Phase 10; f and g stay open).

## Side tasks done 2026-12-13 (owner-approved; details in the linked homes)

- [x] **Reviews on local Ollama** (`de1e256`, live by the owner): `REVIEW_GENERATOR=ollama|gemini|fake`, default `ollama`; `stub` renamed to `gemini`. → `docs/progress/messaging.md` (generator row). Open: prefetch 4 → up to 4 queued Ollama calls sharing the GPU with the agent; kind worker needs a new image.
- [x] **UI Ask screen** `/ask` (`102484c`, live by the owner) → `docs/progress/ui.md`, `docs/progress/agent.md`.
- [x] **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`, live by the owner through the Angular dev proxy) → `docs/progress/agent.md` → "Ask streaming". Open: Envoy route change **not applied** (owner: `kubectl apply -k deploy/k8s/gateway` under `npm run k6:rollout`); buffering through Envoy unverified; route tests (`src/routes/agent.test.ts`, `route-protection.test.ts`) **not reported**.
- [x] **Agent thinking switch** (`3fe3e4f`, live by the owner: first word ~8 s off vs ~15 s on) → `docs/progress/agent.md`.
- [x] **Run guide** `docs/running.md` (`e26adda`): host vs kind, one-worker rule, config switches, symptoms.
- [ ] **Streaming review text** — plan proposed (worker → Redis Streams → SSE endpoint `GET /v1/review-jobs/:id/events`; needs `MAXLEN`/TTL because of `noeviction`, own Envoy rule, retry = reset event), **not approved**.
