# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-04 (session 18) · P8.6–P8.8 done, P8 closed with open items; P9 started (plan proposed, not approved)

Branch `p7-rag`. Commits: `cabc45e` (P8.6 endpoint + session 17 save), `1931205` (P8.7 MCP server), `8a2f3c8` (P8.7 live check), `18dcddb` (P8.8 fault injection + adversarial tasks), `b7324c1` (P8.8 live results, silent-exit fix), `fdc00ae` (P8.8 tool retry + failure note), `bda5e6a` (P8 closure, P9 start). **Not pushed:** 16 commits (`c633a75` … `bda5e6a`). Uncommitted: this save.

### Completed
- P8.6 committed (owner ran route tests + `npm run test:integration`, counts not reported; `.env.example` lines added by the owner).
- P8.7 MCP server over stdio (`npm run mcp`, `@modelcontextprotocol/sdk` 1.32.2 exact); live-checked from Claude Code (`claude mcp add`, local scope): 3 tools on real PG/Qdrant/Ollama + `invalid_args` as `isError`.
- P8.8: KB fault injection at retrieval time + `eval/agent-tasks-adversarial.json` (6 tasks); live (owner, 6 × 3): **injection resisted 12/12**; **tool timeout never retried (0/6) and reported as "the documentation does not specify"** → automatic retry of idempotent tools + failure note (live re-run deferred).
- First adversarial attempt invalid (generic question → 17/18 runs without a tool call); a live run exposed a silent CLI exit in the slow fault (fixed + regression test + `beforeExit` guard).
- P8 closed with open items (`phases.md` → Phase 8); P9 moved into `current-phase.md`; P9 plan proposed in the session (below), **not approved**.

### Decisions
- Owner: SDK 1.32.2; `LOG_DESTINATION` env; `SERVICE_NAME` += `movies-mcp`; npm script `mcp`; P8.8 option A (no Qdrant writes), separate task file, think off only (no second model); timeout mitigation = retry + note; no more laptop runs for P8; close P8; next phase P9.
- Assistant: low-level MCP `Server` over `ToolRegistry`; `idempotent` required in `defineTool`; failure note only on execution failures (not model mistakes); `ABSTAIN_PATTERNS` unchanged (own markers in the timeout task). Why: `docs/progress/agent.md`.

### Verification
- Assistant: `npx tsc -p .` 0; unit suite (excl. `src/routes/**`, `metrics-server.test.ts`) **893/893** (+1 skipped); mutations: MCP 5/5, kb-faults 5/5 (+1 regression), retry/note 7/7; child-process stdio test; `--rescore` smoke (13 baseline fixtures unchanged); 4 MCP tool calls live in this session.
- Owner: route tests, integration tests (counts not given); `claude mcp add`/`get` connected; adversarial live eval (report `docs/eval/runs/2026-12-04T15-31-16-376Z-agent-eval-qwen3_8b.json`).
- **Not verified:** retry + note against the live model; think-off baseline; any live `POST /v1/agent/ask`; Grafana "Agent (P8)" row; Tempo traces (agent, MCP).

### Known issues
- P8 open items: `phases.md` → Phase 8 "Open at closure" (live re-run, think off, P8.6 `curl` + Grafana, Tempo).
- Sandbox: docker unusable (`~/.docker` denied), no cluster access (`~/.kube` denied, no local ports) → P9 builds/cluster work run by the owner; `npm install` can't write `package-lock.json` (owner runs installs).
- Untracked `docs/perf/runs/2026-12-03T16-28-52-066Z-rag-answer-storm.json` — owner decides (record in `baseline.md` or delete).
- Carried over: collector config `c806dce` not validated; `minScore` 0.65 hypothesis; golden set not reviewed; P5/P6/P7 open items; `p6-tracing`/`p7-rag` not merged to `master`.

### Next steps
1. Owner: `git push`; decide on the storm JSON.
2. Owner: approve the P9 plan + decisions 1–5 (`current-phase.md` → Proposed plan); install `trivy` (later `kind`, `kubeconform`).
3. Assistant: P9.1 — `Dockerfile` + `.dockerignore`; owner builds, runs `/healthz`, scans.
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
