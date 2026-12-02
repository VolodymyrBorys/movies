# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-02 (session 14) · P7.5 closed (rate limiting, k6-proved); P7.6 steps 1–3 (fault client, alerts, RAG SLO)

Branch `p7-rag`. Commits: `7339c01` (P7.5 limiter + middleware), `13a180d` (k6 proof, P7.5 closed), `0aa7d35` (P7.6 step 1), `c202fb5` (P7.6 step 2); owner: `c5cc0ff` (`.env.example`). Pushed up to `13a180d`; `c5cc0ff`, `0aa7d35`, `c202fb5` not pushed. **Uncommitted:** P7.6 step 3 (`observability/prometheus/rules/slo.rules.yml`, `tests/rag-slo.rules.test.yml`, `docs/progress/observability.md`) + this doc save. Untracked, owner's: two k6 files `docs/perf/runs/2026-12-01T07-4*` (P6.5b; `…r800-.json` is referenced by `tracing.md` but not in git — commit both, owner to confirm).

### Completed
- Session start: session-13 checkpoint "save uncommitted, not pushed" already outdated (`ae817c5` pushed).
- P7.5: Lua token bucket `src/infrastructure/rate-limiter.ts`; `rateLimit()` middleware on `POST /v1/rag/answer` + review POST (per-IP + global, 429 + `Retry-After`, fail-closed 503); config `src/config/rate-limit.ts`; metric `rate_limit_decisions_total`; k6 `load/k6/rate-limit.ts`; `CLAUDE.md` Redis section updated. D4 token budget deferred → P7.5 closed.
- P7.6 step 1: `FaultGeminiClient` + seam `GeminiGenerateRequest.client`; `RAG_ANSWER_GENERATOR=stub|fault` (dev-only, never real Gemini).
- P7.6 step 2: `rag.rules.yml` (4 alerts) + tests + runbooks.
- P7.6 step 3: RAG answer SLO (availability 99%, latency 95% ≤ 5 s) + 4 burn-rate alerts + tests + runbook.

### Decisions
- Owner (P7.5): D1 fail-closed 503 on the two routes; D2 key = IP; D3 limit every review POST; D4 token budget deferred.
- Owner (P7.6): D1 inject at the SDK client; D2 `RAG_ANSWER_GENERATOR` switch to a fake only; D3 latency SLO on the 5 s bucket; D4 storms by restart.
- Assistant: limiter all-or-nothing over buckets, Redis `TIME`; `RagGenerationFailing` from the generate-stage counter (in a 503 storm every attempt is `retryable_error`); RAG availability ratio `(5xx or vector(0)) / total`. Why: `docs/progress/observability.md`, header of `rate-limiter.ts`.

### Verification
- Assistant: `npx tsc -p .` 0, `npx tsc -p load/k6` 0; vitest excl. `src/routes/**`, `metrics-server.test.ts` → 589/589 (44 files); `probe-span-safety` pass; Lua script in `luajit` with a fake `redis.call`; mutation checks: middleware (4, one survivor → test added), alert rules (7), RAG SLO (8 + `or vector(0)`); `promtool check rules` 57 rules, `promtool test rules tests/*.test.yml` 4/4 SUCCESS; `k6 inspect` thresholds.
- Owner: `npm run test:integration` passed (limiter, then after wiring); `npm test` passed after wiring; k6 `ip` 29 allowed (30 ± 4), `global` 180 (180 ± 11) — first `global` failed: API without the per-IP env (`docs/perf/baseline.md` → P7.5).
- **Not verified:** new rules in the running Prometheus (not reloaded), any alert firing live; `FaultGeminiClient` in a running API; route tests after P7.6 step 1 (no route change, expected unaffected); `rate_limit_decisions_total` vs k6 counts.

### Known issues
- Movies-list availability SLO silent in a total outage with no success counted (`1 - good/total` empty) — documented in `observability.md`, not fixed.
- Fault drills need a non-empty context (score ≥ 0.65) — Qdrant holds hand-written chunks; fast SLO burn needs > 72 answers/h.
- Carried over: `minScore` 0.65 hypothesis; golden set not reviewed by the owner (`rag.md` #21); chunker not used by ingestion (P7.4); Ollama timeout vs 5 s search deadline unmeasured; **collector config `c806dce` not validated**; P6 open items; `p6-tracing` not merged to `master`.

### Next steps
1. Owner: commit P7.6 step 3 + this save (or ask the assistant); `git push`; decide on the two P6.5b k6 files; add `RAG_ANSWER_GENERATOR`, `RAG_FAULT_LATENCY_MS`, `RAG_FAULT_FAILURE_RATE` to `.env.example`; `curl -X POST localhost:9090/-/reload`.
2. Assistant: P7.6 step 4 — Grafana panels in `observability/grafana/dashboards/movies-api.json`.
3. Then step 5/6: k6 `rag-answer.ts` + drills (503 storm, cancellation, deadline) — owner runs; check `generationSkipped === false`.
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
