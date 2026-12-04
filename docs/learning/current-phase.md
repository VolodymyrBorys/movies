# Current phase: P9 — Containers and Kubernetes

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P8 (AI agents / MCP / evals, closed with open items 2026-12-04): `docs/learning/phases.md` → Phase 8 (list "Open at closure"), `docs/progress/agent.md`._

## Status (started 2026-12-04; plan not yet approved)

### Decisions

None yet. Approvals needed before writing infra files (CLAUDE.md: no new infra/dependencies/config without approval): see the plan proposal in the session.

### Plan

- [ ] P9.0 — plan + approvals (Dockerfile, local cluster tool, manifests layout, image scanner)

**Next task:** owner approves the P9 plan.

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
