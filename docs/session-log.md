# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-05 (session 20, start) · P9.1–P9.4 done; P9.5 prerequisite: in-cluster Prometheus (option B)

Branch `p9-k8s`, in sync with `origin/p9-k8s` at `b700788` (P9.4). The session 19 checkpoint (P9.4 "proposed, not approved", branch "not pushed") was outdated: P9.4 was approved, implemented and run after that save.

### Completed (P9, 2026-12-04)
- P9.1 image (`2b0c95a`), P9.2 kind cluster (`c475504`), P9.3 manifests (`3858e4a`), P9.4 migrations Job + `deploy/k8s/deploy.sh` (`b700788`; `deploy/k8s/{shared,app,migrate}`).
- 2026-12-05: owner chose option B for P9.5 metrics (in-cluster Prometheus with pod discovery, not a NodePort/static scrape, not kube-prometheus-stack).

### Verification
- Owner: `npm run k8s:validate` 7/7 + 10/10 valid; `deploy.sh` on kind: Job `nothing to do` → Complete, app `unchanged`, both rollouts ok (details `docs/learning/current-phase.md` → P9.4).
- **Not verified:** scan totals and image size after the dependency cleanup; route tests; any load (P9.5); why the PDB was reported `configured` by `deploy.sh`.

### Known issues
- P9 open: API start failure logged as raw stack trace (`src/server.ts:152`); Prometheus can't scrape pods yet; resources unmeasured (`docs/progress/kubernetes.md` → Known issues).
- Sandbox: no docker, no `~/.kube`, no local ports, `.env*` unreadable, kubeconform schema download fails.
- Carried over: collector config `c806dce` not validated; `minScore` 0.65 hypothesis; golden set not reviewed; P5/P6/P7/P8 open items (`phases.md` → "Open at closure").

### Next steps
1. Done 2026-12-05: in-cluster Prometheus agent (`deploy/k8s/monitoring/`), owner applied on kind: `up{cluster="kind-movies"}` 4/4 = 1, remote-write failures 0; `k8s:validate` 7/7, 10/10, 6/6 valid.
2. P9.5 exercises (rolling update under k6, kill a pod, OOMKill, HPA).
3. Optional: P9.4 failure drill; fix the API start-failure log.
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
