# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-04 (session 19) · P9.1–P9.3 done (image, kind cluster, manifests); P9.4 plan proposed

Branch `p9-k8s` (from `master` after PR #11 merged P6–P8). Commits: `9c4eb71`, `db51b23` (owner: `.env.example` + CLAUDE.md P9.1), `2b0c95a` (P9.1), `c475504` (P9.2), `3858e4a` (P9.3). **Not pushed.** Uncommitted: `CLAUDE.md` (P9.2/P9.3 current state), this save.

### Completed
- `p7-rag` merged into `master` (owner, PR #11; tree identical to `p7-rag`, checked); local `master` fast-forwarded; untracked storm JSON deleted (invalid 2-s run).
- P9 plan + decisions 1–5 approved; tools installed (trivy 0.77.0, kind v0.33.0, kubeconform v0.8.0).
- P9.1 image: `Dockerfile`, `.dockerignore`; two scans; npm + typescript removed from the image; dependency cleanup (`redis` → prod, `ws` bump, `pdfjs-dist`/`mammoth` removed).
- P9.2 kind cluster; P9.3 `deploy/k8s/` applied and working on kind.
- P9.4 options compared, option A proposed (`current-phase.md` → P9.4 proposal), **not approved**.

### Decisions (why: `docs/progress/kubernetes.md`)
- Owner: decisions 1–5; dependency cleanup; `SHUTDOWN_DELAY_MS=5000` instead of preStop; no CPU limits; `NODE_ENV=development`; bookworm kept after trixie comparison.
- Assistant: delete typescript (qdrant peer dep) and npm in the image; ExternalName Services for host deps, Ollama direct (403 via ExternalName); `configMapGenerator`; PSA restricted; `imagePullPolicy: Never`.

### Verification
- Assistant: `npx tsc -p .` 0; unit suite 893/893 (+1 skipped, excl. `src/routes/**`, `metrics-server.test.ts`) after the dependency change; offline import-vs-dependencies check; `kubectl kustomize deploy/k8s` renders 10 objects; trivy advisories for 0.77.0 checked (GitHub API).
- Owner: image build/run/probes/`docker stop`; trivy before/after (node-pkg 32 → 7, gobinary 15 → 0, debian 23) + base comparison; `npm run test:integration` ("passed", counts not given); kind + host reachability; `kubectl apply -k`, 2/2 API Ready, `/readyz` 200, movies list, KB search, worker consumers.
- **Not verified:** `npm run k8s:validate` (sandbox TLS; owner result not reported); scan totals and image size after the dependency cleanup; route tests; any load (P9.5).

### Known issues
- P9 open: API start failure logged as raw stack trace (`src/server.ts:152`); Prometheus can't scrape pods; resources unmeasured (`docs/progress/kubernetes.md` → Known issues).
- Sandbox: no docker, no `~/.kube`, no local ports, `.env*` unreadable (incl. `git add .env.example`), kubeconform schema download fails.
- Carried over: collector config `c806dce` not validated; `minScore` 0.65 hypothesis; golden set not reviewed; P5/P6/P7/P8 open items (`phases.md` → "Open at closure").

### Next steps
1. Owner: `git push -u origin p9-k8s`; review + commit `CLAUDE.md` and this save (or ask the assistant).
2. Owner: `npm run k8s:validate` → report result.
3. Owner: approve P9.4 option A (or choose B/C) → assistant restructures `deploy/k8s/` (`shared` component, `app`, `migrate`, `deploy.sh`); owner runs `deploy.sh` on kind.
4. Before P9.5: decide Prometheus scraping of pods; optionally fix the API start-failure log.
5. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
