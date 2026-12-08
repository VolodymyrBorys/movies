# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-08 (session 23) · P10.5 canary and P10.6 edge done; P10 closed; P11 current (no plan yet)

Branch `p10-gateway`, pushed (0 ahead of `origin/p10-gateway` at `f9bea7e`); PR to `master` created by the owner. Commits after `fc7b262`: P10.5 `a6e9cd1`, `8f6dbf7`, `4cd862e`, `ace60b0`, `ecdbe98`, `c9a6841`; P10.6 `6bc2949`, `90ecb58`, `299b3dd`, `05778af`, `0d3f6ff`, `e35122b`, `474e2ca`, `470874a`, `881c022`, `a515cf3`; closure `f9bea7e`; + this save.

### Completed
- P10.5 canary: `deploy/k8s/canary/` (`component: api-canary`), NetworkPolicies + agent relabel (`track`), header rule `x-canary`, weighted rule (resting weight 0). Bad-canary step d deferred, then closed by P10.6 c.
- P10.6 edge: HTTPRoute rules `default` / `canary-header` / `reads` / `slow` with `timeouts.request` (10 s / 160 s); `deploy/k8s/gateway/backend-traffic-policy.yaml` (retries on `reads` only, local rate limit 1000 req/s on `reads` + `default`); one-command drills `deploy/k8s/gateway/drills/p10-6-*.sh`.
- P10 closed with open items (owner): Phase 10 moved to `phases.md`; P11 in `current-phase.md` (plan not proposed); roadmap, `implementation-status.md`, `CLAUDE.md` "Current state" updated (owner-approved).

### Decisions (why: `docs/progress/kubernetes.md` → P10.5 / P10.6)
- Owner: P10.5 decisions 1–5; P10.5 d deferred (multi-terminal flow) → every later drill is one script; P10.6 decisions 1–6; retry codes 500/502/503 (app maps PG failures to 500); rate limit option A (1000 req/s resting, k6:hpa peaks at 800); DB write approved for the retry-PATCH drill (`psql nebula`).
- Assistant: header rule appended (stable keeps Envoy `rule/0`); `canary-header` mirrors the path/method matches (Gateway API precedence: path > method > headers); route weights patched with `kubectl patch` during drills, file = resting state; lab retry policy on `default` created and deleted by the drill only.

### Verification
- Assistant: `kubectl kustomize` (app, migrate, monitoring, canary, gateway); `promtool check config --syntax-only` (agent config); `bash -n` with macOS `/bin/bash` 3.2 on all drill scripts. `shellcheck` not installed; `kubeconform` not run.
- Owner (kind, k6 via HTTPS): P10.5 a/b/c applies 0 failed (18001 / 18001 / 18000); P10.6 a: agent via Envoy 504 at 15.05 s (Envoy 15 s default); b: agent 200 after 39.4 s, 1 × 5xx at the route apply; c: split 10.05 %, canary error rate 55 %, client 5xx 315 → 2 with 524 retries, rollback < 0.1 s; d: one retried PATCH → version +3, outbox +3, client 504; e: api capped at 300/s, 429 `RL` 96/s. Numbers + k6 summaries: `current-phase` history in `phases.md` → Phase 10, `kubernetes.md` → P10.5/P10.6.
- **Not verified:** code of the 5xx at the cluster-adding route apply; cause of the agent 503 under k6; why Envoy `upstream_rq_5xx` excludes retried attempts (observed only); `x-canary` rate-limit bypass (from config, not load-tested); why `http-to-https` reports `configured` on every apply.

### Known issues
- P10 open items (`phases.md` → Phase 10 "Open at closure"): no app-level write idempotency (`Idempotency-Key`); `x-canary` client-settable; retry budget untuned; no `absent()` alert for job `envoy`; cluster logs not shipped, `kubectl logs` loses access-log lines under load; Envoy `x-request-id` ≠ app `requestId`; two 429 contracts (Envoy `text/plain` vs app JSON + `Retry-After`); stale route parent `http`.
- Carried over: collector config `c806dce` not validated; `192.168.65.254` in policies (`LAB:`); PDB `configured` on every `deploy.sh`; P5–P9 open items (`phases.md`).
- Cluster resting state: canary Deployment running (weight 0, header route only); retry + rate-limit policies applied.
- Sandbox: no docker, no `~/.kube`, no local ports; `.env*` unreadable.

### Next steps
1. Owner: answer the P11 prerequisites — AWS account + region, budget ceiling, start without EKS (Terraform remote state, budget alarm, ECR, CI with OIDC) or with EKS.
2. Assistant (after 1): propose the P11 plan in `current-phase.md` (facts to check incl. current prices, decisions with cost, steps); nothing written to infra before approval; every `terraform apply` / cloud action is run by the owner.
3. Optional before P11: P10 open item "write idempotency" (app change, own plan).
