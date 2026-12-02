# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-02 (session 12) · P7.3 retrieval eval built and run (choice of `minScore`/chunking still open)

Branch `p7-rag`. Commit `0c5bf60` (P7.3: chunker, eval core, `scripts/rag-eval.ts`, `eval/`, first 4 reports, `.gitignore`). Not pushed (`92b5803` and earlier pushed by the owner). This save's doc changes (and session 11's doc save) are uncommitted. Untracked: `.env.example` (owner commits), two k6 files in `docs/perf/runs/` (owner).

### Completed
- Owner: full `npm test` passed after P7.2; `scripts/test-embed.ts` → 768 dims; `git push` of `p7-rag`; `.gitignore` `!.env.example` (leading space fixed by the assistant) + `.cache/`.
- `.env.example` drafted by the assistant (write to the repo root blocked by permissions → scratchpad), copied by the owner.
- P7.3: markdown chunker with offsets; eval core (golden-set schema, evidence → offsets, relevance, hit@k/recall@k/MRR, `minScore` sweep); `scripts/rag-eval.ts` (Ollama, disk cache, `--check`); corpus snapshot + golden set (47 + 10 negatives). Details and results: `docs/progress/rag.md` → Retrieval eval.
- Finding: no chunker existed before (legacy `src/modules/ingestion/*.ts` are empty; test chunks hand-written) — root cause of `rag.md` #3.

### Decisions
- Owner: corpus = frozen snapshot of the repo's docs (option A); eval cache in gitignored `.cache/`; chunk size in characters.
- Assistant: labels = verbatim evidence quotes (chunking-independent, fail-fast); relevant = ≥ half overlap; exact in-memory cosine instead of Qdrant; context mirrors API (top 5, score ≥ minScore); counts not rates in the sweep.

### Verification
- Assistant: `npx tsc -p .` 0; `vitest` excl. `src/routes/**`, `metrics-server.test.ts`: 530/530 (39 files; +23 new); `rag-eval.ts --check` for 400/0, 800/120, 1600/200 → all quotes resolved/reachable; run without Ollama → clean failure, no report.
- Owner: 4 eval runs (t800-o120, t400-o0, t1600-o200, t800-o120-h). Best 800/120: hit@5 72.3%, hit@10 80.9%, MRR 0.562.
- **Not verified:** mutation checks of chunker/eval; `src/routes` tests after P7.3 (no route changes); golden set reviewed by the owner; `.env.example` content after copy (assistant can't read `.env*`).

### Known issues
- nomic score ranges of answerable vs negative questions overlap (0.656–0.893 vs 0.567–0.736): no clean `minScore`; candidate 0.65 = hypothesis.
- 6 questions missed by every config; 10-char chunks in every config — not analysed (`rag.md` #20).
- Golden set assistant-written → lexical bias (`rag.md` #21).
- Chunker not used by ingestion; `upsertDocuments` double upsert + random IDs → P7.4 (`rag.md` #19).
- Carried over: Ollama 10 s API timeout / cold load vs 5 s search deadline unmeasured; changing `EMBEDDING_PROVIDER` without re-index → empty context; **collector config `c806dce` not validated**; P6 open items (`phases.md` → Phase 6); `p6-tracing` not merged to `master`; RAG trace in Tempo and integration tests after P7.1/P7.2 not run.

### Next steps
1. Owner: commit `.env.example`; push `0c5bf60` + doc saves; optionally review `eval/golden-set.json`.
2. Assistant: analyse the misses (`perQuestion` in `docs/eval/runs/*-t800-o120.json`) and the 10-char chunks; then propose `minScore` + chunking defaults (code change → approval) and close `rag.md` #2/#3.
3. Then P7.5 cost controls (plan in `current-phase.md`).
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
