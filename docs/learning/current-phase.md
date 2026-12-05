# Current phase: P10 — Kubernetes networking, Gateway API, Envoy Gateway, TLS

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P9 (containers and Kubernetes, closed with open items 2026-12-05): `docs/learning/phases.md` → Phase 9 (list "Open at closure"), `docs/progress/kubernetes.md`._

## Status (not started; P9 closed 2026-12-05)

Nothing decided yet. At phase start (working agreement in `docs/learning-roadmap.md`): re-check the plan against the cluster as it is (kind, kube-proxy iptables, NodePort 30080 → host 8080 fixed at cluster creation; in-cluster Prometheus agent; metrics-server; HPA on the API), then propose decisions and list approvals — new cluster components (Gateway API CRDs, Envoy Gateway, cert-manager), a CNI that enforces NetworkPolicy (kind's default kindnet: enforcement not checked), possibly a kind cluster re-creation for new port mappings.

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-05)

### Phase 10 — Kubernetes networking, Gateway API, Envoy Gateway, TLS

**Why.** Gateway API is the successor to Ingress with role-separated, portable routing; Envoy Gateway is a conformant implementation that exposes Envoy features (rate limits, retries, timeouts) declaratively.

**Prerequisites.** P9.

**Scope / exercises.**

- Service types, kube-proxy, DNS, NetworkPolicies (default deny, allow API → PG/Redis only).
- GatewayClass/Gateway/HTTPRoute; TLS termination with cert-manager (self-signed locally); HTTP → HTTPS redirect.
- Traffic splitting for canary (weights) under load; header-based routing.
- Edge timeouts/retries — and the danger of retrying non-idempotent `PATCH` (retry amplification); rate limiting.
- Envoy metrics in Prometheus.

**Expected outcomes.** Encrypted ingress, canary rollout procedure, documented edge vs app responsibility for timeouts/retries.

**Verification.** `curl`/k6 against TLS endpoint, canary error budget observed, NetworkPolicy deny verified.
