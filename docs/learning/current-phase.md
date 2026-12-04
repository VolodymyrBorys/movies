# Current phase: P9 — Containers and Kubernetes

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P8 (AI agents / MCP / evals, closed with open items 2026-12-04): `docs/learning/phases.md` → Phase 8 (list "Open at closure"), `docs/progress/agent.md`._

## Status (started 2026-12-04; plan proposed, not yet approved)

### Decisions

None approved yet. **Pending owner approval** (proposed 2026-12-04, assistant recommendation first):

1. Base image: `node:26-bookworm-slim` pinned by digest (glibc, shell for learning/debug) — alt. distroless (no shell; Node 26 image availability not checked), alpine (musl).
2. Local cluster: **kind** (conformant, multi-node for PDB/rolling updates, Gateway API in P10) — alt. k3d, Docker Desktop Kubernetes.
3. Stateful deps stay **on the host** first (PG, Redis, RabbitMQ, Qdrant, Ollama via `host.docker.internal`); StatefulSets optional later (P9.6).
4. Manifests: **kustomize** (plain YAML, built into kubectl) — alt. Helm (hides the mechanism; reconsider in P11).
5. New files: `Dockerfile`, `.dockerignore`, `deploy/k8s/`, npm script `k8s:validate`. Tools to install (owner, brew): `trivy`, `kind`, `kubeconform`. No npm dependencies.

### Facts the plan depends on (checked 2026-12-04)

- No build step: Node v26 runs `.ts` directly (`node src/server.ts`) → the image ships `src/`, `migrations/`, `scripts/migrate.ts` + prod deps; one image for api / worker / migrate (different `command`).
- Shutdown timing: API force-exit 15 s incl. `SHUTDOWN_DELAY_MS` (≤ 10 s) → `terminationGracePeriodSeconds` ≈ 30; worker drains 25 s + 5 s grace, force-exit 40 s (`src/worker.ts`) → grace ≥ 45 s, else the kubelet kills it mid-drain.
- Sandbox: the assistant can't run docker (`~/.docker` denied) or reach a cluster (`~/.kube` denied, no local ports) → the owner builds, scans, applies; the assistant writes files and validates offline (`kubectl kustomize`, `kubeconform`).
- Not present yet: Dockerfile, `.dockerignore`, manifests; `kind`, `k3d`, `kubeconform`, `trivy`, `hadolint` not installed (`docker`, `kubectl`, `helm` are).

### Plan (proposed, not approved)

- [ ] **P9.1 Image** — multi-stage `Dockerfile` (prod deps stage → runtime), non-root, `.dockerignore` (no `.env*`, `.git`, `node_modules`, `docs`, `eval`, `.cache`); owner: `docker build`, `docker run` → `/healthz`, `trivy image`.
- [ ] **P9.2 Cluster** — kind; deps on the host.
- [ ] **P9.3 Manifests** — `deploy/k8s/` (kustomize): Deployments api + worker, Service, ConfigMap, Secret (created by the owner with `kubectl create secret`, never in git), startup/readiness/liveness on `/healthz`/`/readyz`, requests/limits, PDB, `preStop` + grace periods (above); assistant validates offline, owner applies.
- [ ] **P9.4 Migrations Job** before rollout (`migrate:up`).
- [ ] **P9.5 Exercises** — rolling update under k6 with zero errors; kill a pod mid-request; OOMKill; HPA on CPU (k6 runs are heavy: owner may defer).
- [ ] P9.6 (optional) — StatefulSet + PVC for PG/Redis/RabbitMQ; compare with an operator.

**Next task:** owner approves decisions 1–5 (and installs `trivy`) → assistant writes P9.1.

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-04)

### Phase 9 — Containers and Kubernetes

**Why.** Kubernetes is the de facto runtime for this kind of system; it forces explicit answers on health, resources, configuration, secrets and shutdown — most of which the code already partly handles.

**Prerequisites.** P0 (health endpoints, config), P1; worker split (P5) recommended.

**Scope.**

- Multi-stage `Dockerfile`, non-root, minimal image; image scan.
- Local cluster (kind or k3d). Deployments for `api` and `worker`; Services; ConfigMap/Secret; liveness/readiness/startup probes; requests/limits; PodDisruptionBudget.
- Graceful shutdown alignment: `preStop` delay + `terminationGracePeriodSeconds` vs the app's 15 s force-exit timer.
- Stateful dependencies: StatefulSet + PVC for PostgreSQL/Redis/RabbitMQ **for learning**; compare with operators (e.g. CloudNativePG) and managed services (P11).
- HPA on CPU, then on a custom metric (RPS or queue depth) — compare.
- Migrations as a Job before rollout.

**Exercises.** Rolling update under k6 load with zero errors; kill a pod mid-request; OOMKill by low memory limit; HPA scale-out timeline vs load.

**Expected outcomes.** Zero-downtime deploy proven under load; resource numbers derived from P2.

**Verification.** Manifest validation (e.g. `kubeconform`), k6 during rollout, dashboards for pod restarts/throttling.
