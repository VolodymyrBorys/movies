# Learning Roadmap — Movies Production-Engineering Lab

_Created: 2026-11-16 · Restructured: 2026-11-23 (index only; full pre-restructure copy: `docs/sessions/archive/learning-roadmap-2026-11-23.md`)._
_Code is the source of truth. Phase plans are **plans**, not a description of what exists._

**Current phase: none selected (`docs/learning/current-phase.md`). P10.7 app-level write idempotency closed with open items 2026-12-13 (owner; `phases.md` → Phase 10 → P10.7). Remaining selected open items: P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook (trivy gate built 2026-12-13, green on PR #24 2026-12-14 after a cross-spawn bump + 4 nginx CVEs accepted until 2026-12-28); all live drills at the very end (owner, 2026-12-12). P13 Angular UI closed with open items 2026-12-12 (`phases.md` → Phase 13, `docs/progress/ui.md`). P12 Auth closed 2026-12-12 (`docs/progress/auth.md`).** P5 live drills round paused before any drill ran (2026-12-12, plan in `phases.md` → Phase 5). P1 open-items round closed with open items 2026-12-12 (owner). P2 closed with open items 2026-12-11 (owner). P4 closed with open items 2026-12-11 (owner). P3 closed with open items 2026-12-11 (owner). P11 closed with open items 2026-12-09 (owner). P11 = IaC + CD without a cloud (OpenTofu, MinIO state, Moto AWS emulator, GitHub Actions; no AWS account by owner decision). P10 closed with open items 2026-12-08 (owner); P9 closed with open items 2026-12-05 (owner); P8 closed with open items 2026-12-04 (owner); P7 closed with open items 2026-12-03 (owner). Order decided by the owner (2026-11-19): **C** (P3 CRUD + optimistic concurrency, done early) → **D** (P7 RAG endpoints + sync review, done) → **B** (P2 k6 baseline, partly done, rest deferred) → **P5** (done 2026-11-27) → **P6** (owner, 2026-11-27; closed with open items 2026-12-01) → **P7** (owner, 2026-12-01) → **P8** (2026-12-03) → **P9** (owner, 2026-12-04) → **P10** (2026-12-05) → **P11** (2026-12-08, closed 2026-12-09). **No live Gemini runs** (owner, 2026-11-22): Gemini-dependent behavior is verified with mocks only.

## Where things live

| File | Content | Read at session start |
| --- | --- | --- |
| `docs/learning-roadmap.md` | This index: vision, phase status, dependency graph, working agreement | yes |
| `docs/learning/current-phase.md` | Active phase: plan, decisions, step checklist | yes |
| `docs/session-log.md` | Checkpoint of the last session (rewritten on each save) | yes |
| `docs/learning/phases.md` | Plans + status notes of all other phases | no |
| `docs/learning/implementation-status.md` | Implemented / gaps / missing; testing strategy | no |
| `docs/learning/target-architecture.md` | Learning objectives, target architecture | no |
| `docs/progress/<topic>.md` | Technical source of truth per topic (`messaging`, `rag`, `postgres`, `observability`, `tracing`, `agent`, `kubernetes`, `cloud`, `auth`, `ui`); perf: `docs/perf/baseline.md` | when the task needs it |
| `docs/running.md` | How to run: host vs kind mode, one-worker rule, configuration switches, symptoms → cause | when starting/configuring processes |
| `docs/practices.md` | Rollout practices: expand/contract migrations, locks, backfills, deploying changed code; the rollout in progress (board rank) | before a schema change or a rollout |
| `docs/sessions/archive/` | Past session logs, roadmap snapshot | no (history only) |

## 1. Vision

This repository is a **production-engineering learning lab**, not just a Movies API. The Movies API is a deliberately small domain that gives every infrastructure component a real job: reads to cache, writes to invalidate, events to deliver, documents to search, requests to trace.

The goal is to evolve it **incrementally** into a production-like system and, at every step, understand the mechanism well enough to operate and debug it:

- every component is introduced because the system **needs** it (a concrete use case), not because it is on this list;
- every phase ends with **measured or tested evidence** (test, `EXPLAIN ANALYZE`, load test, dashboard, alert fired and resolved);
- simplifications are marked in code (`// LAB: simplified — production would also ...`) and in phase notes.

## Phase status

Order and scope unchanged; details in `docs/learning/phases.md` (P7: `docs/learning/current-phase.md`). ✅ done · ◐ partly done / in progress · ⏳ not started · ⏸ deferred by the owner.

| Phase | Status | Open / deferred |
| --- | --- | --- |
| P0 Foundation and reproducibility | ◐ mostly done | ⏸ compose for app deps (CI added in P11.5: `.github/workflows/ci.yml`) |
| P1 Metrics, dashboards, alerting | ◐ **closed with open items 2026-12-12** (owner): alert inventory (P1.0), inhibition rules — causes suppress derived alerts, never symptoms, synthetic proof (P1.1), PG-stopped drill run 1 → 500 → 503 fix for refused/lost PG connections (P1.2), Watchdog + local dead-man receiver, live-proven with Alertmanager stopped (P1.3); replica-lag alerts done in P3.6f; `docs/progress/observability.md` | ⏸ P1.4 Redis+PATCH, P1.5 errors/latency drills, P1.2 run 2, Watchdog with Prometheus stopped; `HighErrorRatio`/SLO burn never seen live — list in `phases.md` → Phase 1 "Open at closure" |
| P2 Load testing and baseline | ◐ **closed with open items 2026-12-11** (owner): P2.0 smoke passed, P2.1 cached 100–1600 req/s green (re-run with server side 2026-12-11), `scripts/perf-window.ts`, P2.2a cold on the primary green to 1600 req/s (no knee; k6 VU memory finding), P2.2b Redis-down → replica green at 800/1600, cached and cold pattern (closed); P2.2c stalled Redis 3 s / ~24 s / 30 s at 1600: each stalled request one ~101 ms timeout via the replica, 0 wrong bodies, no second wave after the pause, ~180 primary refills for a key expired during the stall (closed); P2.2d p95 repeatable ±10% in 3 runs per condition, p99 varies ×1.5–1.7 (closed); P2.8 report: no saturation to 1600 req/s on any path, alert thresholds reviewed, no change; `docs/perf/baseline.md` | P2.3/P2.4 skipped, P2.6/P2.7 deferred (owner); saturation point / per-pod capacity not measurable on one laptop; b-cold event-loop stalls, 146 start-of-run timeouts unexplained — list in `phases.md` → Phase 2 "Open at closure" |
| P3 PostgreSQL internals | ◐ **closed with open items 2026-12-11** (owner): block C done early (CRUD, ETag/If-Match, expand/contract NOT NULL); P3.1 outbox claim order + retention, P3.2/P3.3 ASC keyset index swapped online (CREATE/DROP INDEX CONCURRENTLY), statistics, buffer cache, visibility map + VACUUM, P3.4 lost update / write skew tests, P3.5 pool + lock drill → `lock_timeout`, typed DB errors, readiness off the app pools; P3.6a–e replica recon, stale-read drill, list cache fill from the primary (re-run: stale 71 s → 0); P3.6f byte-based replication alerts (live-proven); `docs/progress/postgres.md` | integration tests after P3.6, unidentified pre-P3.5 process, `max_slot_wal_keep_size` unlimited, P3.6f guesses, miss burst on the primary unmeasured; ⏸ PgBouncer (no P2 evidence), `shared_buffers` experiment — list in `phases.md` → Phase 3 "Open at closure" |
| P4 Redis | ◐ **closed with open items 2026-12-11** (owner): recon (P4.0), version-bump miss storm 0.07 duplicates per key per version → no stampede protection (P4.1/P4.2), stalled Redis: `rejectInFlight` + 100 ms reply timeout, fail-closed limiter restored (P4.3), eviction silently resets the limiter → `noeviction` + `RedisRejectingWritesOOM` (P4.4), crash restored an old version key → new list version on every reconnect (P4.5); `docs/progress/redis.md` | P4.6 replica + Sentinel not started; head-of-line on one connection; 100 ms timeout unvalidated under load; `allkeys-lru` and OOM pass-through not exercised; limiter refund after a crash accepted — list in `phases.md` → Phase 4 "Open at closure" |
| P5 RabbitMQ and workers | ✅ done 2026-11-27 (PR #1): outbox relay, review consumer, retry/DLQ, metrics/alerts/dashboard, graceful shutdown; `docs/progress/messaging.md` | ⏸ live drills (P5.4 live run, 5.5f, P5.6 SIGTERM) and P5.7 exercises not run; P5.4b reconciliation implemented 2026-12-13 (int tests + drill open) |
| P6 Tracing and centralized logging | ◐ **closed with open items 2026-12-01** (owner): one trace API → outbox → broker → worker (6.0–6.2), `trace_id` in pino (6.3), span safety + probe (6.4), `npm run verify:trace` (6.5a), logs in local ES correlated by `trace_id` (6B.0–6B.1), ILM `movies-logs` + collector dataset/de-dup (6B.2 steps 0–3); `docs/progress/tracing.md` | collector config `c806dce` validated (2026-12-11) and verified live (6B.2 step 4, 2026-12-12; found kind worker competing with the host worker); 6B.3 Kibana views, 6B.4 drill + runbook, overhead numbers (6.5b), optional 6.5c/6B.5 — list in `phases.md` → Phase 6 "Open at closure" |
| P7 RAG in production | ◐ **closed with open items 2026-12-03** (owner): endpoints, errors, deadlines, metrics, delimiters (D0–D6), RAG spans (P7.1), embedding provider switch / Ollama (P7.2), retrieval eval + chunking/`minScore` defaults (P7.3), queue ingestion with deterministic point IDs, live-run (P7.4), rate limiting, k6-proved (P7.5), fault client + `rag_*`/rate-limit alerts + answer SLO + Grafana row (P7.6); `docs/progress/rag.md` | ⏸ P7.6 drills (no alert seen firing live; 499-in-metrics hypothesis), exercises, contention re-run; token budget deferred; `minScore` 0.65 hypothesis, golden set review; answer-quality eval → P8 — list in `phases.md` → Phase 7 "Open at closure" |
| P8 Agents / MCP / evals | ◐ **closed with open items 2026-12-04** (owner): Ollama `qwen3:8b` agent with three read-only tools, bounded loop, GenAI spans/metrics, deterministic eval + fixtures (10/13), `POST /v1/agent/ask` + concurrency gate, MCP server (stdio, live-checked), exercises: injection resisted 12/12, tool-timeout finding → retry + failure note; `docs/progress/agent.md` | ⏸ live re-run of the adversarial set with the mitigation, think-off comparison, P8.6 live `curl` + Grafana, Tempo trace — list in `phases.md` → Phase 8 "Open at closure" |
| P9 Containers and Kubernetes | ◐ **closed with open items 2026-12-05** (owner): image + scans (P9.1), kind (P9.2), kustomize manifests (P9.3), migrations Job + `deploy.sh` (P9.4), pod metrics via in-cluster agent + cAdvisor, zero-error rollouts under k6, pod kill, bad memory limit without outage, measured resources, HPA on CPU with metrics-server (P9.5); `docs/progress/kubernetes.md` | ⏸ HPA timeline numbers (h1 not captured), unverified K2b kill / OOM reason / RSS-heap, R3/R4, custom-metric HPA, restart/throttling dashboards, P9.6 StatefulSets — list in `phases.md` → Phase 9 "Open at closure" |
| P10 Gateway API / Envoy / TLS | ◐ **closed with open items 2026-12-08** (owner): kind re-created with HTTPS mapping (P10.0), NetworkPolicy default deny + per-process egress (P10.1), Envoy Gateway as the only entry (P10.2), TLS with cert-manager + 301 redirect (P10.3), Envoy metrics + dashboard row + cert-expiry alert (P10.4), canary with header route, exact weighted split, bad-canary error budget, rollback < 0.1 s (P10.5), edge timeouts per request class (fixed Envoy's 15 s default that cut the agent), retries on reads only (retry-PATCH = 3 writes proven), local rate limit (P10.6); `docs/progress/kubernetes.md` | ✅ app-level write idempotency → P10.7 closed with open items 2026-12-13 (`Idempotency-Key` on movie writes + expired-key cleanup + UI key on the status PATCH (f); drill open); ✅ `x-canary` restriction 2026-12-14 (api key + 10 req/s per match, verified in kind, fails closed); ⏸ retry budget, edge `absent()` alert, cluster log shipping, unexplained 5xx at a cluster-adding route apply — list in `phases.md` → Phase 10 "Open at closure" |
| P11 AWS / Terraform / EKS / CD | ◐ **closed with open items 2026-12-09** (owner), scope revised to "IaC + CD without a cloud" (no AWS account): MinIO remote state + lock/restore (P11.0–P11.1), platform imported under OpenTofu + drift drill (P11.2), module + `moved` (P11.3), ESO from Moto Secrets Manager (P11.4), CI on GitHub Actions (P11.5), encrypted plan → approval → apply in CI (P11.6), kind ↔ EKS mapping, managed vs self-hosted decision (accepted: RDS, ElastiCache, RabbitMQ in-cluster), cost estimate, destroy procedure (P11.7); `docs/progress/cloud.md` | ⏸ destroy runbook not run, reject + red-run drills, nginx 1.30.7 digest bump (`.trivyignore` expires 2026-12-28), unverified prices; not emulated: IAM enforcement, VPC/NAT, EKS, managed services, OIDC → AWS — list in `phases.md` → Phase 11 "Open at closure" |

| P12 Auth (sessions, roles) | ◐ **closed with open items 2026-12-12** (owner): own server-side sessions in PG (`app_users`/`app_sessions`), scrypt (OWASP params, ≈195 ms), CLI-created users, roles admin/viewer, CSRF `Origin` allow-list, `__Host-` cookie, login rate limit + per-user client buckets, login-vs-disable race closed with `FOR SHARE`, `auth_logins_total` (no reason label), expired-session cleanup in the worker, clients (k6, drills, `verify:trace`) on sessions; live drill green (fixation, CSRF, roles, revocation, timing 0.9 % apart, 429); `docs/progress/auth.md` | ⏸ k6 login storm, P3/P4/P10.6 drills with sessions, `/v1/metrics` via Envoy (pre-existing), `trust proxy`, login-failure alert, OIDC — list in `auth.md` → "Open items" |
| P13 Angular UI | ◐ **closed with open items 2026-12-12** (owner): `web/` Angular 22 + Tailwind + CDK (PrimeNG dropped: commercial license), typed API layer, session/guards, keyset list + details, admin edit with `If-Match`/412 flow, review polling, 95 unit tests, Playwright e2e (owner: OK); API changes: list `title` (cache key v2), `/me` anonymous → 200 `{user:null}`; P13.7 proxy drill + route/int tests green, P13.8 nginx + strict CSP behind Envoy in kind, edge drill + e2e green, gateway apply under k6 0 failed; `docs/progress/ui.md` | ⏸ canary still on API image `p9.5`, web pod resources, CI job `web` unseen, RAG/agent screens — list in `ui.md` → "Open items" |

## Phase order

Order is chosen so each phase produces the **measurement tools or infrastructure the next one needs**. Each phase lists: why, prerequisites, scope, exercises, expected outcomes, verification. Any new dependency, schema change or infra file in a phase still requires explicit approval when the phase starts (see `CLAUDE.md`).

### Dependency graph

```
P0 Foundation ──┬─▶ P1 Metrics/Alerts ──┬─▶ P2 Load testing ──┬─▶ P3 PostgreSQL
                │                       │                     ├─▶ P4 Redis
                │                       │                     └─▶ P5 RabbitMQ ──▶ P6 Tracing + Logs
                │                       │
                │                       └─▶ P7 RAG in production ──▶ P8 Agents / MCP / Evals
                │                                (P6 recommended before P8)
                └─▶ P9 Containers + Kubernetes ──▶ P10 Gateway API / Envoy / TLS ──▶ P11 AWS / Terraform / EKS / CD
                       (needs P0 health endpoints, P1 metrics; P5 for worker split)
```

Tracks after P2 can interleave: **backend** (P3–P6), **AI** (P7–P8), **platform** (P9–P11). Basic CI (typecheck + tests) can be added at any time from P0.

## 7. Working agreement per phase

1. Start: re-check this document's status against code; list required approvals (dependencies, schema, infra, CI).
2. Implement one mechanism at a time; mark simplifications with `// LAB:`.
3. Prove it (test, plan, load test, alert drill).
4. Finish: write `docs/progress/<topic>.md` (format as in `docs/progress/rag.md`), update `docs/learning/implementation-status.md`, the phase status table above and the "Current state" in `CLAUDE.md`.
