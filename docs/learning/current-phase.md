# Current phase: P7 — RAG in production

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P6 (tracing + logs, closed with open items 2026-12-01): `docs/learning/phases.md` → Phase 6 (list "Open at closure"), `docs/progress/tracing.md`._

## Status (started 2026-12-01; no plan approved yet)

Already done before the phase became current (block D, 2026-11-22; details `docs/progress/rag.md`):

- [x] Endpoints `POST /v1/knowledge-base/search`, `POST /v1/rag/answer`: Zod (question ≤ 1000 chars, `limit` ≤ 20), request-scoped `AbortSignal` (client disconnect + deadline + shutdown), typed errors → 400/499/502/503/504
- [x] Per-stage metrics (embed, search, generate latency; tokens; skipped generations; retries)
- [x] Prompt-injection hardening of the prompt blocks (structural, D6)
- [x] Synchronous review (D4) → replaced by the async review in P5

Open (phase scope + `rag.md` → Known issues / Not implemented):

- [ ] **Retrieval evaluation**: golden set → expected documents; recall@k, MRR; choose `minScore` (default 0, `rag.md` #2) and chunking params (chunks very short, #3); eval score tracked over time
- [ ] **Ingestion via queue** (P5 infrastructure) with idempotent upserts (deterministic point IDs)
- [ ] **Cost controls**: per-request token budget, rate limiting on billable endpoints (#14)
- [ ] **RAG stage spans** (carried over from P6: no `withSpan` in `src/modules/rag`)
- [ ] Alerts / Grafana panels / SLO for `rag_*` (#17)
- [ ] Exercises: chunk size → re-index → re-run eval; Gemini 503 storm → behaviour and alerting; cancellation under load

**Decisions needed before a plan** (owner):

1. **Embeddings for the eval.** All Gemini calls are stubbed (owner, 2026-11-23) and `embedDocument` refuses; a retrieval eval without real vectors measures nothing. Options: (a) bounded live `embedContent` calls (billable, cheaper than generation); (b) local embedding model only for the eval (new dependency, vectors differ from production); (c) embed the golden set and corpus once, cache vectors on disk, eval runs offline and reproducibly afterwards. Assistant recommendation: (c) on top of a single approved (a) run.
2. **Order of work.** Assistant proposal: RAG stage spans first (no billable calls, reuses P6 tooling) → retrieval eval (after decision 1) → ingestion via queue → cost controls.

**Next task:** owner answers decisions 1–2 → assistant writes the plan for the first step (no implementation before approval).

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-01)

### Phase 7 — RAG in production

**Why.** The RAG core exists and is unit-tested; what is missing is everything that makes it operable: an API, deadlines, typed errors, metrics, and a way to know if answers are good. Open issues are listed in `docs/progress/rag.md`.

**Prerequisites.** P0, P1 (P6 recommended).

**Scope.**

- ✅ (2026-11-22) `POST /v1/knowledge-base/search` and `POST /v1/rag/answer`: Zod validation (max question length), request-scoped `AbortSignal` tied to client disconnect + overall deadline + shutdown, typed errors → 400/499/502/503/504.
- ◐ Per-stage metrics (embed, search, generate latency; tokens; skipped generations; retries) — done 2026-11-22; spans in P6.
- **Retrieval evaluation**: golden set of questions → expected documents; recall@k, MRR; use it to choose `minScore` and chunking parameters.
- ✅ (2026-11-22, D6) Prompt-injection hardening of the prompt blocks (delimiter neutralization for `<context>`/`<question>`/`<movie>`, single-line headers), documented threat model. Structural only; random boundaries and an injection eval set → P8.
- Ingestion via queue (P5) with idempotent upserts (deterministic point IDs).
- Cost controls: per-request token budget, rate limiting.
- ✅ (2026-11-22, D4) Synchronous `POST /v1/movies/:id/review` (Gemini): measure latency, timeouts, 503 behavior — the evidence that motivates the async version in P5 (owner decision, 2026-11-19). Without live Gemini runs (owner, 2026-11-22) the evidence is the design (30 s deadline vs. retries/backoff, 503 mapping) plus mocked tests, not measurements.

**Exercises.** Change chunk size → re-index → re-run eval; Gemini 503 storm → behavior and alerting; cancellation under load.

**Expected outcomes.** RAG endpoints with SLOs and an eval report that justifies parameter choices.

**Verification.** Unit + HTTP tests (mocked Gemini/Qdrant), opt-in integration run against real services (billable → approval), eval score tracked over time.
