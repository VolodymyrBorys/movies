# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-05 (session 20) · P9.5 done, P9 closed with open items; P10 started (plan approved, P10.0 cluster config written)

Branch `p9-k8s`, pushed by the owner up to `c8b0839`. Commits: `6d2fcdc` (agent), `dd3834f` (id fix), `2a9dc6f` (P9.5a), `dbc4f48` (P9.5b), `1ab80a8`, `3ad326d`, `3ca85fc` (P9.5c), `c6be768` (P9.5d), `c8b0839` (P9 closure docs), + this save. PR `p9-k8s` → `master`: description prepared (not in the repo), creation by the owner not confirmed.

### Completed
- P9.5 exercises (details `docs/progress/kubernetes.md` → P9.5a–d): in-cluster Prometheus agent + cAdvisor; zero-error rollouts under k6; pod kill; bad memory limit without outage; api resources from measurements; metrics-server + HPA on CPU.
- **API bug fixed** (`dd3834f`): `z.uuid()` rejected ~87% of seeded movie ids → `movieIdSchema` = `z.guid()` (HTTP params + `review.requested.movieId`); agent `getMovie` left as is (P8 open item 8).
- P9 closed with open items (owner) → `phases.md` → Phase 9; P10 plan + decisions approved (`current-phase.md`).
- P10.0 (uncommitted, **not applied**): `deploy/kind/cluster.yaml` — 8443 → 30443 mapping, node image pinned `kindest/node:v1.36.4@sha256:099e…`.
- Archive repair: the session 19 checkpoint had been overwritten at session start without archiving → restored from `b700788` into `docs/sessions/archive/2026-12.md`.

### Decisions (why: `docs/progress/kubernetes.md`, `current-phase.md`)
- Owner: in-cluster Prometheus (agent + remote_write); id contract widened to any 8-4-4-4-12 hex; skip OOM-under-load, right-size from data; metrics-server vendored; HPA owns api replicas; close P9 with deferred evidence; P10 decisions 1–4 (re-create kind with 2 ports; `install.sh` with pinned URLs + sha256 + server-side apply; server-side dry-run for CRs; API → ClusterIP behind Envoy).
- Assistant: node v1.36.4 (Envoy Gateway v1.9 tested on k8s 1.33–1.36, bundles Gateway API v1.6.1); ClusterRole `nodes/metrics`, not `nodes/proxy`; agent `strategy: Recreate`.

### Verification
- Assistant: `npx tsc -p .` 0; unit suite 903/903 (+1 skipped, excl. `src/routes/**`, `metrics-server.test.ts`); `k6:typecheck`; `k6 inspect`; `promtool check config --agent`; `kubectl kustomize` of all overlays; release/compatibility facts via GitHub API.
- Owner: `k8s:validate` 7/7, 10/10, 6/6; agent 4/4 targets, cAdvisor 3/3; k6 runs R1–R2b, K1–K2b, mem100/400, oom-bad-limit, resources (`docs/perf/runs/`); HPA reached 4 replicas, no failures (no summary); route tests + `test:integration` after the id fix passed (counts not given).
- **Not verified:** HPA timeline; K2b kill; step-3 OOM reason; RSS/heap baseline; kubeconform on the metrics-server overlay; anything of P10.0 (cluster not re-created yet).

### Known issues
- P9 open items: `phases.md` → Phase 9 "Open at closure" (HPA h2 re-run from the repo root first).
- Sandbox: no docker, no `~/.kube`, no local ports (Prometheus queries via the owner), `.env*` unreadable, kubeconform schema download fails; `gh` can't read its config.
- Carried over: collector config `c806dce` not validated; P5–P8 open items (`phases.md`).

### Next steps
1. Owner: create the PR `p9-k8s` → `master` if not done (body: ask the assistant to regenerate; the scratchpad copy may be gone).
2. Owner: P10.0 — `kind delete/create` with the new config, `kind load docker-image movies:p9.5`, namespace + Secret `movies-secrets`, `apply -k` monitoring + metrics-server, `deploy/k8s/deploy.sh`; check: nodes v1.36.4, `/readyz` 200 on :8080, HPA targets not `<unknown>`, `up{cluster="kind-movies"}` 4 × 1, cAdvisor 3 × 1, `npm run k6:rollout -- -e DURATION=30s -e RUN_LABEL=p10-0-smoke`.
3. Assistant: record P10.0 results, commit, then P10.1 (NetworkPolicy; first look up the `host.docker.internal` IP from a pod).
