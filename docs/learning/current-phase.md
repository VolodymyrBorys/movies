# Current phase: P9 — Containers and Kubernetes

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P8 (AI agents / MCP / evals, closed with open items 2026-12-04): `docs/learning/phases.md` → Phase 8 (list "Open at closure"), `docs/progress/agent.md`. Technical details, scan numbers, findings: `docs/progress/kubernetes.md`._

## Status (started 2026-12-04; plan approved by the owner 2026-12-04)

### Decisions

Decisions 1–5 **approved by the owner (2026-12-04)**, as proposed:

1. Base image: `node:26-bookworm-slim` pinned by digest (glibc, shell for learning/debug) — alt. distroless (no shell; Node 26 image availability not checked), alpine (musl). Re-checked 2026-12-04: trixie-slim is not cleaner (trivy) → bookworm stays.
2. Local cluster: **kind** (conformant, multi-node for PDB/rolling updates, Gateway API in P10) — alt. k3d, Docker Desktop Kubernetes.
3. Stateful deps stay **on the host** first (PG, Redis, RabbitMQ, Qdrant, Ollama via `host.docker.internal`); StatefulSets optional later (P9.6).
4. Manifests: **kustomize** (plain YAML, built into kubectl) — alt. Helm (hides the mechanism; reconsider in P11).
5. New files: `Dockerfile`, `.dockerignore`, `deploy/k8s/`, npm script `k8s:validate`. Tools (owner, brew): `trivy` 0.77.0, `kind` v0.33.0, `kubeconform` v0.8.0 — installed. No npm dependencies.

Later owner decisions (2026-12-04): dependency cleanup (`redis` → `dependencies`, `ws` bump, remove `pdfjs-dist` + `mammoth`); P9.3 settings: `SHUTDOWN_DELAY_MS=5000` instead of preStop, no CPU limits (resources = hypothesis), `NODE_ENV=development` (host PG has no TLS).

### Facts the plan depends on (checked 2026-12-04)

- No build step: Node v26 runs `.ts` directly (`node src/server.ts`) → the image ships `src/`, `migrations/`, `scripts/migrate.ts` + prod deps; one image for api / worker / migrate (different `command`).
- Shutdown timing: API force-exit 15 s incl. `SHUTDOWN_DELAY_MS` (≤ 10 s) → `terminationGracePeriodSeconds` 30; worker drains 25 s + grace, force-exit 40 s (`src/worker.ts`) → grace 50 s.
- Sandbox: the assistant can't run docker (`~/.docker` denied) or reach a cluster (`~/.kube` denied, no local ports); kubeconform can't download schemas (TLS) → the owner builds, scans, applies, validates; the assistant writes files and renders with `kubectl kustomize`.
- Local DB name is `nebula` (not the `.env.example` placeholder); Secret `movies-secrets` exists in namespace `movies` (owner).

### Plan (approved 2026-12-04)

- [x] **P9.1 Image** (done 2026-12-04, `2b0c95a`) — multi-stage `Dockerfile`, non-root, pinned base, `.dockerignore` allow-list; typescript (qdrant peer dep) and npm removed from the image; trivy node-pkg 32 → 7, gobinary 15 → 0. Owner: build, run, probes, `docker stop`, scans, `test:integration` — passed.
- [x] **P9.2 Cluster** (done 2026-12-04, `c475504`) — `deploy/kind/cluster.yaml` (1 control-plane + 2 workers, host 127.0.0.1:8080 → NodePort 30080); host deps reachable from a pod (owner).
- [x] **P9.3 Manifests** (done 2026-12-04, `3858e4a`) — `deploy/k8s/` (kustomize): api ×2 + NodePort + PDB, worker ×1, hashed ConfigMap, ExternalName Services, PSA restricted. Owner: applied on kind, 2/2 API pods Ready on two nodes, `/readyz` 200, movies list + KB search ok, worker consumers started; `npm run k8s:validate` 10/10 valid.
- [x] **P9.4 Migrations Job** (done 2026-12-04, option A approved by the owner) — `deploy/k8s/{shared,app,migrate}`, `deploy/k8s/deploy.sh`, `k8s:validate` over both overlays. Owner: `k8s:validate` 7/7 + 10/10 valid; `deploy.sh` on kind: Job `nothing to do` → Complete, app objects `unchanged` (PDB reported `configured`, cause unchecked), both rollouts ok.
- [ ] **P9.5 Exercises** — rolling update under k6 with zero errors; kill a pod mid-request; OOMKill; HPA on CPU (k6 runs are heavy: owner may defer). Prerequisite: decide how Prometheus scrapes pods.
- [ ] P9.6 (optional) — StatefulSet + PVC for PG/Redis/RabbitMQ; compare with an operator.

Open items found in P9 (details `docs/progress/kubernetes.md` → Known issues): API start failure logged as a raw stack trace (`src/server.ts:152`); Prometheus can't scrape pods; resources unmeasured; image size after the dependency cleanup not reported.

### P9.4 design (approved by the owner 2026-12-04, option A; rationale `docs/progress/kubernetes.md` → Migrations Job)

`scripts/migrate.ts` facts: idempotent (`nothing to do`), `advisoryLockMode: "fail"` (a concurrent runner fails immediately), `lock_timeout=5s` (transient failure under traffic), exit code 1 for every failure, needs only `config.postgres` + the `postgres` Service.

| Option | How | Cons |
| --- | --- | --- |
| **A. Separate Job + `kubectl wait` (recommended)** | apply Job → `wait --for=condition=complete` → apply app | needs a deploy script |
| B. init container in the API pod | every pod migrates at start | replicas race for the advisory lock (one fails, restarts); runs on every scale-out; a failed migration leaves all new pods in Init |
| C. Helm hook / Argo CD sync wave | tool orders it | no Helm (decision 4); Argo CD is P11 |

Option A layout (restructures `deploy/k8s/`; applied objects unchanged): `shared/` (`kind: Component`: namespace, external Services, `configMapGenerator`, `images`, labels — one place for the image tag, so the Job and the Deployments always run the same tag), `app/` (api, worker), `migrate/` (Job: `restartPolicy: Never`, `backoffLimit: 2`, `activeDeadlineSeconds: 300`, `ttlSecondsAfterFinished: 86400`, `SERVICE_NAME=movies-cli`, same securityContext), `deploy.sh` (delete old Job — its pod template is immutable → apply migrate → wait complete → apply app → rollout status). `kubectl apply -k deploy/k8s` stops working; `k8s:validate` covers both overlays. Rule kept: migrations run while old pods still serve → expand/contract only.

**P9.5 prerequisite done (2026-12-05):** in-cluster Prometheus agent, option B (`deploy/k8s/monitoring/`, `docs/progress/kubernetes.md` → Metrics from pods). Owner: applied on kind, `up{cluster="kind-movies"}` 4/4 = 1, remote-write failures 0; `k8s:validate` 7/7, 10/10, 6/6 valid.

**Next task:** P9.5a rolling update under k6 (plan approved 2026-12-05): `load/k6/rollout.ts` + `npm run k6:rollout` written; R1/R2 run 2026-12-05: 0 connection / 0 5xx errors during `rollout restart`, but 43% 400s from an id-validation bug (fixed: `movieIdSchema` = `z.guid()`); image `p9.5`. Re-runs (owner): R1b (`deploy.sh` p9.1 → p9.5, keep-alive) 0 conn / 0 5xx (only old-pod 400s until 47 s); R2b (`REUSE=0`, restart) 0 / 18001 failed. **P9.5a done** (GET only; R3/R4 not run) — `docs/progress/kubernetes.md` → P9.5a. P9.5b kill pod (2026-12-05): force delete 0 errors, crash (SIGKILL) 2 connection errors in 40 ms (keep-alive); K2b (`REUSE=0` crash) 0 errors but the kill was not verified — **deferred check** (`kubernetes.md` → P9.5b, K2b row). P9.5c memory/OOMKill (steps 1–4 approved 2026-12-05): step 1 cAdvisor done (3/3 kubelets up); step 2 baseline: api 84→91 MiB working set, ≤ 0.07 cores at 200 req/s/pod (RSS/heap re-query pending); step 3 bad limit 48Mi: 0/24001 failed, OOM reason not recorded (deferred) ; step 4 skipped (owner, option A) → api resources right-sized (100m / 128Mi / 256Mi limit), rollout 0/18001 failed. **P9.5d HPA** (plan approved 2026-12-05: vendored metrics-server v0.9.1, `hpa.yaml` 2–4 @ 50% CPU, `replicas` removed, `k6:hpa` stairs) — applied, run h1: scaled to 4, 0 failed (owner; k6 summary + HPA timeline not captured → timings unmeasured); P9.5d HPA needs metrics-server (separate approval). cAdvisor / kube-state-metrics when the OOMKill / restart exercises need them. Optional P9.4 failure drill (owner): a broken migration in a throwaway branch → Job `Failed`, app not rolled out, old pods still serve.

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
