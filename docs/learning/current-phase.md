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

- [x] **a. Migration** (approved 2026-12-13): `migrations/1797148785506_idempotency_keys.sql` (SQL reviewed by the owner before the file was written). **Not applied yet** — owner: `npm run migrate:up` (integration globalSetup migrates the test DB itself).
- [x] **b. App** (2026-12-13, assistant: `tsc` clean, `idempotency.test.ts` 24/24; route tests written, need port binding → owner): `src/modules/idempotency/idempotency.ts` (`runIdempotent`: claim → work → store/release in one `PG.transaction`; 422 `IDEMPOTENCY_KEY_REUSED`; TTL constant 24 h, no env var), `idempotency-http.ts` (header → context, `sendStoredResponse`, `Idempotent-Replayed: true`), `movies.responses.ts` (2xx built once, sent and stored), repository write methods take an optional `client`, metric `idempotency_requests_total{route,outcome}` (`executed|replayed|not_stored|key_reused`; an in-flight timeout is a 503 in `http_requests_total`). `resetState` truncates `idempotency_keys` (FK to `app_users` would break TRUNCATE). **LAB note:** replay is equal as JSON, not byte-equal — `jsonb` reorders object keys (`json` would keep them; not changed: the migration file is locked by the hook).
- [x] **c. Integration tests** (passed, owner 2026-12-13) written (`src/modules/idempotency/idempotency.int.test.ts`), **owner runs** `npm run test:integration`: HTTP repeat POST/PATCH/DELETE → one write + replay; 422; 412 not stored; in-flight duplicate waits then replays; wait > `lock_timeout` → `55P03` (proves the hypothesis); original rollback → duplicate executes; keys per user; expired key taken over.
- [ ] **d. Retention** in the worker + metrics.
- [ ] **e. Docs:** API contract, `kubernetes.md` → P10.6 edge-vs-app table, `phases.md`, CLAUDE.md "Current state".
- [ ] **f. (optional, owner to decide later)** UI sends a key on create/edit and retries with the same key.
- [ ] **g. Drill (owner, live; at the end with the other drills):** P10.6 d with a key → 1 commit + replays; an edge retry racing an in-flight write → 503.

Owner (2026-12-13): migration applied; `npm test` → 1 failure (route test sent Cyrillic in a header: Node's HTTP client refuses it before sending → test uses Latin-1 `café`, Cyrillic stays in the unit test; re-run pending). `npm run test:integration` passed (owner, 2026-12-13; count not recorded) — `lock_timeout` bounds the unique-conflict wait (55P03) confirmed.

**Next task:** owner re-runs `npm test` (route tests) + live review on qwen; then the UI Ask screen, then step d (retention).

## Side tasks (owner-approved 2026-12-13)

- [x] **Review generator on local Ollama** (2026-12-13, assistant: `tsc`, unit tests; live run → owner). Owner decision: default `ollama`, config only (nothing in the UI); `REVIEW_GENERATOR=ollama|gemini|fake` (**`stub` renamed to `gemini`** — still the Gemini stub; real Gemini only via `{ geminiStub: false }` in code). `src/modules/reviews/ollama-review-generator.ts`: same instruction/prompt/temperature 0.7/1024 output tokens as Gemini (exported from `movie-review-generation.service.ts`), think off, `num_ctx` 8192 = agent default (Ollama reloads the runner on a different `num_ctx`), one call per attempt (retries = handler's TTL queues), `AgentModelError` → `RagUpstreamError` (404 model missing = permanent). `OLLAMA_URL`/`OLLAMA_CHAT_MODEL` shared with the agent, `REVIEW_OLLAMA_TIMEOUT_MS` default 60 s (max 85 s < 90 s handler deadline). `OllamaChatClient` gained optional `temperature`/`numPredict` (agent unchanged). `verify:trace` uses `gemini`. **Live (owner, 2026-12-13): review generated by `qwen3:8b` via the UI (202 after a status change; the first attempt showed an old `fake` review = 200 dedupe per movie version).** Run guide: `docs/running.md`. Open: live latency with think off (hypothesis: well under 60 s), prefetch 4 → up to 4 queued Ollama calls sharing the GPU with the agent; kind worker image needs a rebuild + tag bump to get it.
- [x] **UI screen for `POST /v1/agent/ask`** (2026-12-13, assistant: `ng test` 104/104, `ng lint`, prettier; live → owner): route `/ask` (guard viewer+, nav link "Ask" when signed in), `web/src/app/core/api/agent-api.ts`, `web/src/app/features/ask/`: question (≤ 2000), elapsed timer, Cancel = unsubscribe → request aborted → server cancels the run (499), answer as text only, stop reason / model / time / tokens / tool calls, `AGENT_BUSY`/`RATE_LIMITED` block the button for `Retry-After`. Not verified: Angular dev proxy with a 60–150 s request (hypothesis: no proxy timeout), the screen in kind (needs a `movies-web` rebuild).
- [ ] **Streaming review text** (owner question 2026-12-13) — plan proposed, not approved.
