# Current phase: P10 — Kubernetes networking, Gateway API, Envoy Gateway, TLS

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P9 (containers and Kubernetes, closed with open items 2026-12-05): `docs/learning/phases.md` → Phase 9 (list "Open at closure"), `docs/progress/kubernetes.md`._

## Status (started 2026-12-05; plan approved by the owner 2026-12-05)

### Facts the plan depends on (checked 2026-12-05)

- Versions: Envoy Gateway v1.9.4, Gateway API v1.7.0 (latest), kind v0.33.0, cloud-provider-kind v0.12.0. cert-manager: **v1.21.3** (corrected 2026-12-07 — the v1.20.5 noted on 2026-12-05 supports k8s 1.32–1.35 only; v1.21 supports 1.33–1.36, cert-manager supported-releases table).
- Envoy Gateway v1.9 compatibility matrix: Kubernetes **v1.33–v1.36** tested, Gateway API **v1.6.1** compiled in (not v1.7.0). kind v0.33.0 defaults to node v1.37.0 → node image pinned to **v1.36.4** (digest from the kind release notes).
- kind ≥ v0.24 enforces NetworkPolicy in the default CNI (kindnet + kube-network-policies; release notes) → no CNI change; enforcement still to be proven by a deny test.
- Envoy Gateway `install.yaml` 4 MB, `cert-manager.yaml` 1 MB → client-side apply exceeds the 256 KB last-applied annotation; `apply --server-side` needed.
- Envoy Gateway creates a `LoadBalancer` Service per Gateway; kind has no LB → NodePort with fixed ports. Host port mappings are fixed at cluster creation.
- NetworkPolicy matches IPs, not names: ExternalName Services don't help; egress to host deps needs an `ipBlock` for `host.docker.internal`.
- Measured from a pod (owner, 2026-12-07): `host.docker.internal` → `192.168.65.254` (IPv4 only); `postgres`/`redis`/`rabbitmq`/`qdrant` are CNAMEs to it; CoreDNS Service `10.96.0.10`, pods `k8s-app=kube-dns` in `kube-system`; docker network `kind` = `172.18.0.0/16` (+ unused IPv6 range).

### Decisions (approved by the owner 2026-12-05)

1. **Exposure:** re-create kind with host 8080 → 30080 (HTTP) and 8443 → 30443 (HTTPS); Envoy proxy Service = NodePort with fixed ports — alt. one port only (no HTTP→HTTPS redirect), cloud-provider-kind (extra host process).
2. **Install of Envoy Gateway / cert-manager:** `deploy/k8s/platform/install.sh` — pinned release URLs, sha256 check, `apply --server-side`; Gateway API CRDs only from the Envoy Gateway bundle — alt. vendoring (+5 MB, unreviewable diffs), Helm (decision 4 of P9).
3. **Validation of our CRs:** `kubectl apply --dry-run=server` on the cluster (CRD schema + CEL); `k8s:validate` uses kubeconform `-ignore-missing-schemas` for the new overlay.
4. **Entry point:** after P10.2 the API Service is `ClusterIP`; all external traffic through Envoy; k6 → `https://localhost:8443` with `insecureSkipTLSVerify` (self-signed CA, `LAB:`).

### Plan

- [x] **P10.0 Cluster re-creation** — `deploy/kind/cluster.yaml`: second mapping 8443 → 30443, node image pinned v1.36.4; redeployed by the owner 2026-12-07 (nodes v1.36.4, smoke k6 0 / 3002 failed); `deploy.sh` now checks the Secret's shape (two bring-up failures from hand-typed values). Post-deploy probes/HPA/`up` not reported — `docs/progress/kubernetes.md` → P10.0.
- [x] **P10.1 Services / DNS / kube-proxy + NetworkPolicy** — `deploy/k8s/shared/network-policies.yaml`: default deny in `movies`; ingress api ← kind nodes (NodePort SNAT; Envoy from P10.2) + monitoring, worker ← monitoring; egress DNS + `192.168.65.254/32` on per-process ports. Proven 2026-12-07 (owner): foreign pod and wrong-port/internet egress time out, fresh pods start under the policies, k6 0 / 3001 failed — `docs/progress/kubernetes.md` → P10.1.
- [x] **P10.2 Envoy Gateway** — done 2026-12-07 (owner): `install.sh` (v1.9.4, sha256, server-side apply), `deploy/k8s/gateway/` (Gateway + EnvoyProxy in `gateway`, HTTPRoute in `movies`), api Service → ClusterIP, Envoy NodePort 30080 (patch, `externalTrafficPolicy: Cluster`), `api-ingress` = agent + Envoy pods only. Cutover gap ≈ 2 s for new connections, invisible to keep-alive k6 (0 / 18001); via Envoy 0 / 3002 failed — `docs/progress/kubernetes.md` → P10.2.
- [x] **P10.3 TLS** — done 2026-12-07 (owner; commits `2588033`, `50e0307`, `8213cad`): cert-manager v1.21.3, local CA → `movies-tls`, `https` listener on host :8443, `http` = 301 redirect only, k6 via HTTPS. k6 0 / 18001 failed for HTTPS, redirect and in-place renewal; deleting the Secret under load → 8 × 5xx in ~70 ms (delete ≠ rotate) and exposed an invalid Service patch (fixed: complete ports) — `docs/progress/kubernetes.md` → P10.3. Plan as approved below.
  - facts: `cert-manager.yaml` v1.21.3 1.03 MB, sha256 `c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74` (= GitHub asset digest, re-computed locally); 6 CRDs, namespace `cert-manager`, Deployments `cert-manager`, `cert-manager-cainjector`, `cert-manager-webhook` (images `quay.io/jetstack/*:v1.21.3`, tags). Installed HTTPRoute CRD (experimental) allows redirect codes 301/302/303/307/308, default 302 (standard channel: 301/302 — my understanding, unchecked). k6 cannot trust a custom CA (unchecked in k6 docs) → `--insecure-skip-tls-verify`.
  - decisions: (1) `install.sh` + cert-manager component (same pin/sha256/server-side apply), wait for the 3 Deployments; a first Issuer apply may hit the webhook before it serves → re-apply. (2) PKI in `gateway` (`deploy/k8s/gateway/pki.yaml`): Issuer `selfsigned` → Certificate `movies-ca` (isCA, ECDSA P-256, 10 y) → Issuer `movies-ca` (namespaced, not ClusterIssuer) → Certificate `movies-tls` (dnsNames `localhost`, ipAddresses `127.0.0.1`, 90 d); explicit Certificate, not cert-manager's gateway-shim. (3) listener `https` 443 `Terminate` with `movies-tls`, `allowedRoutes` = `movies`; EnvoyProxy patch + `443 → 30443`; listener `http` `allowedRoutes: Same`, only the platform route `gateway/http-to-https` (`RequestRedirect` scheme https, port 8443 — host port ≠ listener port, `LAB:`; 301, standard-channel only; 301 may turn POST into GET — documented, no HSTS). (4) no-gap order: app route on both listeners first, then detach from `http` + redirect. (5) `package.json` `k6:rollout`/`k6:hpa` → `BASE_URL=https://127.0.0.1:8443` + `--insecure-skip-tls-verify`. (6) chain proven with `curl --cacert` (public `ca.crt` exported to `$TMPDIR`); never add the CA to the macOS keychain.
  - steps: a `install.sh` (cert-manager; Envoy Gateway re-apply = no-op) · b `pki.yaml` + `https` listener + patch 443 + route on both listeners → both Certificates Ready, `openssl s_client` (issuer, SAN), `curl --cacert` 200, without it curl exit 60, :8080 still 200, k6 HTTPS 0 failed · c redirect + route on `https` only + `package.json` → `curl -si http://127.0.0.1:8080/v1/movies` 301 with `Location: https://127.0.0.1:8443/v1/movies`, `npm run k6:rollout` 0 failed · d rotation: `kubectl -n gateway delete secret movies-tls` under k6 → reissued, new serial, Envoy reloads via SDS without restart, 0 failed.
- [x] **P10.4 Envoy metrics** — done 2026-12-07 (owner; commits `cecbdb6`, `469f4f2` + docs): job `envoy` in the agent, Q1 all traffic via Envoy (A≈B≈C≈100/s), Q2 Envoy-local 5xx = 503 `NC` `cluster_not_found` while the listener Secret is missing, Q3 TLS panels + `EnvoyCertExpiringSoon` (< 20 d); findings: `kubectl logs` loses access-log lines under load (rotation), k6 over TLS is HTTP/2 — `docs/progress/kubernetes.md` → P10.4. Plan as approved below.
  - questions it must answer: (Q1) does all external traffic pass Envoy (Envoy downstream rate ≈ upstream rate ≈ app `http_requests_total` under k6; kubelet probes hit pods directly)? (Q2) which 5xx are Envoy's own (local reply) vs the api's — downstream minus upstream 5xx, + access-log `response_code`/`response_flags` (answers the P10.3 d1 code); (Q3) TLS seen by the edge: handshakes, handshake errors, days until cert expiry before/after a renewal. The P10.2 cutover hypothesis cannot be re-checked retroactively (would need a new cutover); P10.5 canary is the next chance.
  - facts to confirm first (my understanding, unchecked): Envoy Gateway proxy exposes `/stats/prometheus` on container port 19001; stats labels `envoy_cluster_name`, `envoy_response_code_class`, `envoy_http_conn_manager_prefix`; `envoy_server_days_until_first_cert_expiring` exists; one Envoy cluster per HTTPRoute rule (if weighted backendRefs share one cluster, P10.5 can't split by Envoy cluster stats → app metrics per Deployment).
  - decisions proposed: (1) discovery `role: pod` in `envoy-gateway-system`, keep label `gateway.envoyproxy.io/owning-gateway-name=movies` + the metrics port (explicit, like `movies-pods`) — alt. `prometheus.io/*` annotations (generic, any annotated pod). (2) RBAC: Role + RoleBinding (pods get/list/watch) in `envoy-gateway-system` — alt. ClusterRole (broader). (3) `metric_relabel_configs` keep-list (downstream rq/cx, upstream rq/cx/timeouts/retries, listener SSL, cert expiry, `envoy_server_live`); raw series count measured once before filtering. Job name `envoy`, labels `pod`/`node`. (4) Grafana row "Edge — Envoy (P10)" in `movies-api.json`: rps by class downstream vs upstream, p99 `envoy_http_downstream_rq_time`, connections, TLS handshakes/errors. (5) One alert `EnvoyCertExpiringSoon` (days < 20 — corrected in step e: cert-manager renews at 30 d left, so < 30 would fire before every normal renewal) + promtool test; error-rate alerts at the edge deferred.
  - steps: a confirm facts on the pod (owner) · b scrape + RBAC + keep-list → targets up, series count · c Q1 under `npm run k6:rollout` · d Q2: one 404 (upstream 4xx) and the d1 Secret-delete repeated (local-reply 5xx, code + flags) · e Q3 + dashboard row + alert test.
  - files: `deploy/k8s/monitoring/{prometheus.yml,rbac.yaml}`, `observability/grafana/dashboards/movies-api.json`, `observability/prometheus/rules/` + `tests/`. No new dependencies; NetworkPolicy unaffected (no policies in `monitoring`/`envoy-gateway-system`).
- [ ] **P10.5 Canary** — `movies-api-canary`, HTTPRoute weights 90/10 under k6; split from Envoy metrics.
- [ ] **P10.6 Edge timeouts / retries / rate limit** — `BackendTrafficPolicy`: retry GET vs retry PATCH (amplification); local rate limit (no Redis).

**Next task:** P10.5 Canary — plan to be proposed and approved first (open question from P10.4: whether weighted backendRefs share one Envoy cluster → split visible only in app metrics per Deployment).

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
