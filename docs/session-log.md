# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-07 (session 22, final save) · P10.3 TLS and P10.4 Envoy metrics done; P10.5 canary plan proposed

Branch `p10-gateway`, **not pushed** (owner confirmed mid-session). Commits after `baf0f4b`: P10.3 `2588033`, `50e0307`, `8213cad`, `5739b8d`, `861690a`; mid-session save `d14d8e2` (archived); P10.4 `cecbdb6`, `dd4b50c`, `cba0f98`, `469f4f2`, `cfdc715`, `0896f2f`; P10.5 plan `9daf26b`; + this save.

### Completed
- P10.3 TLS: cert-manager v1.21.3 in `install.sh`, local CA PKI (`deploy/k8s/gateway/pki.yaml`), `https` listener on host :8443, `http` = 301 redirect only, k6 scripts on HTTPS; EnvoyProxy Service patch with complete ports (fix after a drill).
- P10.4 Envoy metrics: agent job `envoy` + Role in `envoy-gateway-system`; Q1 all traffic via Envoy, Q2 Envoy-local 5xx identified, Q3 TLS; Grafana row "Edge — Envoy (P10)"; alert `EnvoyCertExpiringSoon` + promtool tests + runbook.
- P10.5: plan proposed in `current-phase.md` (decisions 1–5), not approved; no files.
- Docs: `docs/progress/kubernetes.md` → P10.3, P10.4; `observability.md` runbook; roadmap, `implementation-status.md`, `CLAUDE.md` "Current state" (owner-approved, P10.3 and P10.4).

### Decisions (why: `docs/progress/kubernetes.md` → P10.3 / P10.4)
- Owner: P10.3 decisions 1–6; P10.4 decisions 1–5; Q2 closed by metrics (+ the code from a second drill).
- Assistant: complete ports in the Service patch; step d of P10.3 redone as in-place renewal (Secret delete = failure-mode finding); keep-list built from the owner's raw dump (drop `admin`/`eg-*`, `gateway/movies`); alert threshold 20 d, not 30 (cert-manager renews at 30 d left); runbook anchor in `observability.md`.

### Verification
- Assistant: `bash -n install.sh`; `kubectl kustomize` (gateway, monitoring); `promtool check config --syntax-only` (agent config); `promtool check rules` + `promtool test rules` (all 5 test files pass); dashboard JSON parses, insert-only diff; k6 summaries read from JSON. `kubeconform` not run (permission denied).
- Owner, k6 `rollout.ts` 100 req/s × 3 m via HTTPS: P10.3 HTTPS 0/18001, redirect 0/18001, Secret delete 8 × 5xx, renewal 0/18001; P10.4 Q1 0/18001 (A≈B≈C≈100/s, pods 50.5/49.9), Q2 10 × 5xx (downstream 5xx ≈ 10, no upstream 5xx series), Q2 re-run 7 × 5xx = 7 × `503 NC cluster_not_found` in the streamed access log, Q3 renewal 0/18001. Controller log of the Secret delete; raw Envoy dump 2298 series / 513 names; `start_time` of the oldest log line (rotation).
- Owner reported "все ок" without outputs: P10.3 openssl/curl/301/serial; P10.4 series count after filtering, rule loaded/inactive, panels with data, TLS error +1, days around renewal.
- **Not verified:** that `envoy_server_days_until_first_cert_expiring` covers the xDS client cert; SDS reload mechanism (inferred); kubelet log-rotation default (10 MiB, assumed); `cx_active` = 1 with two pods; downstream 4xx 2 vs upstream 1.3; 404 window on :8080 at P10.3 step c; fresh-install behavior of the old patch.

### Known issues
- No target-down / `absent()` alert for job `envoy` (`LAB:`).
- `kubectl logs` loses Envoy access-log lines under load (rotation): stream with `logs -f` during drills; cluster logs are not shipped to Elasticsearch.
- Carried over: PDB `configured` on every `deploy.sh`; server dry-run of `deploy/k8s/gateway` fails on a fresh cluster; `192.168.65.254` in policies (`LAB:`); duplicate `"component"` key in worker logs; P10.2 keep-alive cutover hypothesis unproven (HTTPS k6 is HTTP/2 — not comparable); `up{cluster="kind-movies"}` after P10.2 not reported; collector config `c806dce` not validated; P5–P9 open items (`phases.md`).
- Sandbox: no docker, no `~/.kube`, no local ports, kubeconform schema download fails; `.env*` unreadable.

### Next steps
1. Owner: push `p10-gateway`; PR `p9-k8s` → `master` if not created.
2. Owner: approve / change the P10.5 canary plan (`current-phase.md`, decisions 1–5; main trade-offs: separate `component: api-canary`, bad canary via `PG_STATEMENT_TIMEOUT_MS=1`).
3. Assistant (after approval): P10.5 step a — NetworkPolicies select `component In (api, api-canary)`, agent relabel adds `track`; owner verifies stable unchanged.
