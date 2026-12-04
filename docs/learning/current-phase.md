# Current phase: P9 — Containers and Kubernetes

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P8 (AI agents / MCP / evals, closed with open items 2026-12-04): `docs/learning/phases.md` → Phase 8 (list "Open at closure"), `docs/progress/agent.md`._

## Status (started 2026-12-04; plan approved by the owner 2026-12-04)

### Decisions

Decisions 1–5 **approved by the owner (2026-12-04)**, as proposed:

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

### Plan (approved 2026-12-04)

- [x] **P9.1 Image** (done 2026-12-04) — multi-stage `Dockerfile` (prod deps stage → runtime), non-root, `.dockerignore` (no `.env*`, `.git`, `node_modules`, `docs`, `eval`, `.cache`); owner: `docker build`, `docker run` → `/healthz`, `trivy image`.
  - Written (assistant, 2026-12-04): `Dockerfile` (base `node:26.13.1-bookworm-slim` pinned by index digest; `npm ci --omit=dev --ignore-scripts`; `USER 1000:1000`; exec-form `CMD node src/server.ts`; `NODE_ENV` not set in the image), `.dockerignore` (allow-list). Offline check: every bare import of the shipped code is a prod dependency **except `redis`** (devDependency; reaches the image only via the deprecated stub `@types/redis` → `redis: "*"`) — fix pending owner approval (move to `dependencies`). Owner (2026-12-04): build, digest check, run, `/healthz`/`/readyz`, `docker stop` — "all ok" (numbers such as image size not recorded). Scan (owner, trivy 0.77.0, 2026-12-04, HIGH+CRITICAL, image built from the first Dockerfile):
    - debian 12.15: 23 (22 H, 1 C). C = zlib CVE-2023-45853 (minizip API, `will_not_fix`). 4 with a Debian fix not yet in the pinned base (libpam ×4 pkgs, libzstd1, zlib1g CVE-2026-85091); the rest `affected`/`fix_deferred` in tools the app never runs (util-linux/mount, systemd-homed, ncurses, perl).
    - node-pkg: 32 (31 H, 1 C) = **25 in npm's own bundled modules** (tar ×19, brace-expansion ×2, undici 6.28.0 ×4) + 7 ours: undici 7.29.1 ×4 (exact pin of `@qdrant/js-client-rest`), cross-spawn 7.0.6 ×2 incl. the C (Windows-only; via MCP SDK and OTel gcp detector), ws 8.22.1 ×1 (via `@google/genai` `^8.21.0`, fixed 8.23.0).
    - gobinary: 15 H in `@typescript/typescript-linux-arm64` (TS 7 native `tsc`) — in the prod image because `@qdrant/js-client-rest` declares `typescript` a required peer dependency.
    - `trivy config Dockerfile`: 26/27; DS-0026 (LOW, no HEALTHCHECK) accepted — Kubernetes uses its own probes.
  - Fix 1 (assistant, Dockerfile): delete npm/npx/corepack in the runtime stage; delete `typescript` + `@typescript/*` after `npm ci` (qdrant's runtime JS never imports it, checked). Expected: node-pkg 32 → 7, gobinary 15 → 0. **Re-scan (owner, 2026-12-04): debian 23 (22 H, 1 C), node-pkg 7 (6 H, 1 C = cross-spawn, Windows-only), no gobinary target; `/app/node_modules/typescript` absent; no `npm` on PATH; image 452 MB (disk usage).** Note: deleting npm in a later layer hides it from the filesystem and the scanner but does not shrink the image (the base layer still holds the bytes).
  - Base comparison (owner, 2026-12-04, HIGH+CRITICAL, OS layer only): `node:26-bookworm-slim` (re-published 2026-12-01) = debian 12.15, **23 (22 H, 1 C), 10 unique CVEs — identical to the pinned digest** (the 4 Debian-fixed ones are not in it yet) → no reason to refresh the pin now. `node:26-trixie-slim` = debian 13.8, **51 H, 0 C, 14 unique CVEs** (util-linux ×4 CVEs across 8 packages, sqlite ×3, openssl ×2 fixed upstream) → trixie is not cleaner; **decision 1 (bookworm) stands**. Both bases also carry npm's `tar` 7.5.22 (19 H), which our runtime stage deletes.
  - Dependencies (owner ran, 2026-12-04): `redis` moved to `dependencies` (`^6.4.0`; lock 6.3.0 → 6.4.0 incl. `@redis/*`), `ws` 8.22.1 → 8.23.1, `pdfjs-dist` + `mammoth` removed (42 lockfile entries changed, nothing unexpected; `@napi-rs/canvas` native binaries gone). Assistant: `npx tsc -p .` 0; unit suite (excl. `src/routes/**`, `metrics-server.test.ts`) 893/893 (+1 skipped). Owner (2026-12-04): rebuild, re-scan, smoke run (`/healthz`, `/readyz`, `docker stop`) and `npm run test:integration` — "all passed" (new scan totals, image size and test counts not reported).
  - Resolved decisions (kept for history): `ws` → 8.23.0 (`npm update ws`, lockfile only); unused prod deps `pdfjs-dist` (pulls native `@napi-rs/canvas`) and `mammoth` (no imports in `src/`/`scripts/`); `redis` → `dependencies`.
- [x] **P9.2 Cluster** (done 2026-12-04) — kind; deps on the host. `deploy/kind/cluster.yaml`: 1 control-plane + 2 workers, host 127.0.0.1:8080 → NodePort 30080. Owner: cluster created, image loaded (`kind load docker-image`); from a pod (our image, `node` + `net.connect`) `host.docker.internal` reaches PG 5432, Redis 6379, RabbitMQ 5672, Qdrant 6333, Ollama 11434 — all ok (node list and server version not recorded).
- [ ] **P9.3 Manifests** — `deploy/k8s/` (kustomize): Deployments api + worker, Service, ConfigMap, Secret (created by the owner with `kubectl create secret`, never in git), startup/readiness/liveness on `/healthz`/`/readyz`, requests/limits, PDB, `preStop` + grace periods (above); assistant validates offline, owner applies.
- [ ] **P9.4 Migrations Job** before rollout (`migrate:up`).
- [ ] **P9.5 Exercises** — rolling update under k6 with zero errors; kill a pod mid-request; OOMKill; HPA on CPU (k6 runs are heavy: owner may defer).
- [ ] P9.6 (optional) — StatefulSet + PVC for PG/Redis/RabbitMQ; compare with an operator.

**Next task:** P9.3 — owner approves the manifest plan (proposed 2026-12-04 in the session), then the assistant writes `deploy/k8s/`.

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
