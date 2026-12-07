# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-07 (session 21) · P10.0–P10.2 done (kind re-created, NetworkPolicy, Envoy Gateway); P10.3 plan approved

Branch `p9-k8s` pushed by the owner (up to `d430908`); work continues on `p10-gateway` (created by the owner). Commits: `c66fd8d` (P10.0 + Secret check), `d430908`, `ef91fd0` (P10.1), `20d3ed3`, `9de7379` (P10.2), `0b99b55`, + this save. `p10-gateway` pushed: not confirmed.

### Completed
- P10.0: kind re-created (nodes v1.36.4, host 8443 → 30443); two bring-up failures, both hand-typed Secret values (placeholder `<real>`, stray `aaaa` prefix in `RABBITMQ_URL`) → `deploy.sh` now rejects a malformed `movies-secrets` before touching the cluster.
- P10.1: `deploy/k8s/shared/network-policies.yaml` — default deny, DNS, per-process egress to `192.168.65.254/32`, ingress api/worker; deny proven.
- P10.2: `deploy/k8s/platform/install.sh` (Envoy Gateway v1.9.4), `deploy/k8s/gateway/`, api Service → ClusterIP, Envoy owns NodePort 30080, `api-ingress` = agent + Envoy pods only.
- P10.3: plan + decisions approved (cert-manager **v1.21.3**, not v1.20.5); recorded in `current-phase.md`; no files written.
- `CLAUDE.md` "Current state" updated for P10.0, P10.1, P10.2 (owner-approved each time).

### Decisions (why: `docs/progress/kubernetes.md` → P10.0–P10.2, `current-phase.md`)
- Owner: Secret shape check in `deploy.sh`; P10.1 plan; P10.2 decisions 1–5 incl. `k8s:validate` + gateway overlay; P10.3 decisions 1–6 incl. v1.21.3 and `package.json` k6 → HTTPS.
- Assistant (from source/artifacts): `externalTrafficPolicy: Cluster` (EG default `Local` drops traffic arriving on the control-plane); fixed NodePort via `envoyService.patch` (no `nodePort` field); policy peer = owning-gateway labels; temporary 30443 for verification before the cutover.

### Verification
- Assistant: `bash -n` + stub-`kubectl` test of the Secret check (3 cases); `kubectl kustomize` of all overlays; sha256 of EG `install.yaml` and `cert-manager.yaml` = GitHub asset digests; facts from EG v1.9.4 source (labels, port shift, Service patch, defaults). kubeconform in the sandbox fails (TLS to GitHub raw), owner ran it.
- Owner: nodes v1.36.4; migrations under policies; deny tests (foreign pod → api/worker, api → 5672/9090/1.1.1.1 timeout); fresh pods under policies; `install.sh` OK; Gateway Programmed, HTTPRoute Accepted/ResolvedRefs; `k8s:validate` all valid. k6 `rollout.ts` 100 req/s: P10.0 0/3002; P10.1 0/3001 ×2; Envoy on :8443 0/3002; cutover 0/18001 (keep-alive) while new connections saw a ≈ 2 s gap; via Envoy after policy tightening 0/3002.
- **Not verified:** `up{cluster="kind-movies"}` after P10.2 step e; that k6 bypassed Envoy during the cutover (hypothesis → P10.4 Envoy metrics); conntrack survival of a newly applied deny; Qdrant/Ollama egress from fresh pods by a request.

### Known issues
- `poddisruptionbudget.policy/movies-api configured` on every `deploy.sh` though unchanged — cause unknown (`kubectl diff -k deploy/k8s/app`).
- Server dry-run of `deploy/k8s/gateway` fails on a fresh cluster (`namespaces "gateway" not found`): dry-run creates nothing.
- `192.168.65.254` (Docker Desktop) in the policies is not a contract (`LAB:`).
- Worker log lines carry a duplicate `"component"` key (pino child bindings) — noticed, not investigated.
- Sandbox: no docker, no `~/.kube`, no local ports, kubeconform schema download fails; `.env*` unreadable.
- Carried over: collector config `c806dce` not validated; P5–P9 open items (`phases.md`).

### Next steps
1. Owner: push `p10-gateway`; PR `p9-k8s` → `master` if not created.
2. Optional, owner: `up{cluster="kind-movies"}` (4 × 1) and `kubectl diff -k deploy/k8s/app` (PDB).
3. Assistant: P10.3 step a–c files per `current-phase.md` (install.sh + cert-manager v1.21.3, `pki.yaml`, `https` listener, patch 443, route on both listeners; then redirect + `package.json`).
4. Owner: P10.3 steps a–d (commands given with the files), incl. the rotation exercise.
