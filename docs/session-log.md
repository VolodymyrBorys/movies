# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-05 (session 20) · P9.5 done, P9 closed with open items; P10 current, not started

Branch `p9-k8s`. Pushed up to `b700788` (P9.4); **commits from `6d2fcdc` on are not pushed**. No PR to `master` yet.

### Completed
- Docs re-synced at session start (session 19 checkpoint was stale: P9.4 had been done).
- P9.5 prerequisite (`6d2fcdc`): in-cluster Prometheus agent (pod discovery, remote_write to the host Prometheus, `--web.enable-remote-write-receiver`), `deploy/k8s/monitoring/`.
- P9.5a (`dd3834f`, `2a9dc6f`): `load/k6/rollout.ts`; zero-error rollouts under 100 req/s; **API bug fixed**: `z.uuid()` rejected ~87% of seeded movie ids → `movieIdSchema` = `z.guid()` (HTTP params + `review.requested.movieId`, regression test); agent `getMovie` not fixed (P8 open item 8).
- P9.5b (`dbc4f48`): pod kill — force delete 0 errors, crash 2 connection errors.
- P9.5c (`1ab80a8`, `3ad326d`, `3ca85fc`): cAdvisor scrape; memory/CPU baseline; 48Mi limit in a rollout → 0 errors (rollout stalls); api resources 100m / 128Mi / 256Mi limit.
- P9.5d (`c6be768`): metrics-server v0.9.1 vendored, HPA 2–4 @ 50% CPU, `replicas` removed from `api.yaml`, `load/k6/hpa-stairs.ts`.
- P9 closed with open items (owner, option C); P10 plan moved into `current-phase.md`.

### Decisions (why: `docs/progress/kubernetes.md`)
- Owner: in-cluster Prometheus (option B, agent + remote_write); fix of the id validation (API contract widened to any 8-4-4-4-12 hex); skip OOM-under-load (option A) and right-size from data; metrics-server vendored; HPA owns replicas; close P9, defer evidence gaps.
- Assistant: same job names as the host jobs + `cluster="kind-movies"`; Role in `movies` only, ClusterRole `nodes/metrics` (not `nodes/proxy`); `strategy: Recreate` for the agent; agent tool fix reverted (fixture prompt hash).

### Verification
- Assistant: `npx tsc -p .` 0; unit suite 903/903 (+1 skipped, excl. `src/routes/**`, `metrics-server.test.ts`) after the id fix; `k6:typecheck`; `k6 inspect`; `promtool check config --agent`; `kubectl kustomize` of all overlays.
- Owner: `k8s:validate` 7/7, 10/10, 6/6 (metrics-server overlay result not reported); agent 4/4 targets, cAdvisor 3/3; k6 runs R1–R2b, K1–K2b, mem100/400, oom-bad-limit, resources (summaries in `docs/perf/runs/`); HPA reached 4 replicas without failures (owner's words).
- **Not verified:** route tests and `test:integration` after the id fix; HPA timeline (no summary/timeline captured); K2b kill; OOM reason in step 3; RSS/heap baseline.

### Known issues
- P9 open items: `docs/learning/phases.md` → Phase 9 "Open at closure" (HPA h2 re-run from the repo root first).
- Sandbox: no docker, no `~/.kube`, no local ports (Prometheus queries go through the owner), `.env*` unreadable, kubeconform schema download fails.
- Carried over: collector config `c806dce` not validated; P5–P8 open items (`phases.md` → "Open at closure").

### Next steps
1. Owner: `git push` (`p9-k8s`), then a PR to `master` (or ask the assistant to prepare it).
2. Owner: route tests + `npm run test:integration` after the id fix (`dd3834f`).
3. Optional, owner: HPA re-run h2 from the repo root with the timeline loop (`phases.md` → Phase 9 item 1).
4. P10 start: assistant re-checks the cluster facts and proposes decisions/approvals (Gateway API + Envoy Gateway, cert-manager, NetworkPolicy enforcement in kind).
