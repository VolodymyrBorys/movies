# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-02 (session 13) · P7.3 closed (miss analysis, chunker hygiene, defaults applied); P7.5 plan proposed

Branch `p7-rag`. Commits `8d170d6` (P7.3 close: golden-set fixes, chunker hygiene, `tableRows`, defaults, docs, CLAUDE.md) and `e40722b` (8 eval reports). Not pushed (`8b28505` and earlier are on `origin`). This save's doc changes are uncommitted. Untracked/staged, owner's: `.env.example` (staged `A`, not committed), two k6 files in `docs/perf/runs/`.

### Completed
- Session start: session 12's "doc saves uncommitted / `0c5bf60` not pushed" was already outdated (both in `8b28505`, pushed).
- P7.3 (a) miss analysis of the 6 always-missed questions, offline from the embedding cache (scratchpad scripts, not in the repo). Details: `docs/progress/rag.md` → Retrieval eval.
- Golden set: 3 defects fixed (`tr-router-leak`, `tr-baggage` style, `rag-client-disconnect`); evidence quotes unchanged.
- Chunker hygiene: heading-only sections join the next one; `minChars` (merge short sections, heading + start of its body, extend short tails).
- Table-aware chunking (`tableRows`) built and measured: worse → kept as opt-in eval option (owner: option A).
- Defaults applied: `DEFAULT_CHUNKING` 800/120/100; `EmbeddingProfile.minScore` (nomic 0.65, Gemini 0) as the context default in `KnowledgeBaseSearchService` → affects `/v1/knowledge-base/search` and `/v1/rag/answer` with Ollama.
- `CLAUDE.md` Current state (P7.3 line) updated with owner approval; P7.3 closed in `current-phase.md` / roadmap.
- P7.5 detailed plan proposed (in `current-phase.md`), decisions D1–D4 pending.

### Decisions
- Owner: fix golden-set defects; chunker hygiene; table-aware experiment; keep `tableRows` (A); apply defaults.
- Assistant: `minScore` lives in the embedding profile (cosine scales differ per model); Gemini 0 until measured; `DEFAULT_CHUNKING` excludes `tableRows`.

### Verification
- Assistant: `npx tsc -p .` 0; `vitest` excl. `src/routes/**`, `metrics-server.test.ts` → 544/544 (39 files); chunker table logic mutation-checked (4 mutations, each caught); `rag-eval.ts --check` for 400/0, 800/120, 1600/200 (± `--min-chars 100`, `--table-rows 1/3`) → all evidence reachable; corpus: 0 chunks < 100 chars with defaults, no mid-word chunk ends.
- Owner: eval runs on golden set `cfa47ce3878b`: `t800-o120` = `t800-o120-m100` (hit@5 72.3%, hit@10 83.0%, MRR 0.565); `-r3` hit@5 66.0% / MRR 0.553; `-r1` 66.0% / 0.532.
- **Not verified:** HTTP route tests after the `minScore` default (sandbox can't bind ports; fixture score 0.9 → expected to pass); live API with Qdrant (`technical_documents_nomic` holds hand-written chunks, real scores may differ from eval); golden set not reviewed by the owner.

### Known issues
- Remaining misses are vocabulary/domain gaps (e.g. "low on memory/disk" ↔ "alarm `blocked`") — not fixable by chunking; query rewriting → P8 or another embedding model (`rag.md` #20).
- `minScore` 0.65 = hypothesis on 57 questions; 7/10 negatives still get context (`rag.md` #2 residual). Golden set assistant-written → lexical bias (`rag.md` #21).
- Chunker not used by ingestion; `upsertDocuments` double upsert + random IDs → P7.4 (`rag.md` #19).
- Carried over: Ollama 10 s timeout / cold load vs 5 s search deadline unmeasured; changing `EMBEDDING_PROVIDER` without re-index → empty context; **collector config `c806dce` not validated**; P6 open items (`phases.md` → Phase 6); `p6-tracing` not merged to `master`; RAG trace in Tempo and integration tests after P7.1/P7.2 not run.

### Next steps
1. Owner: `npm test` (incl. route tests); commit this doc save (or ask the assistant); `git push`; commit `.env.example`.
2. Owner: decide P7.5 D1–D4 (`current-phase.md` → P7.5).
3. Assistant: P7.5 step 1 — Lua token bucket in `src/infrastructure/rate-limiter.ts` + integration tests (owner runs them).
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
