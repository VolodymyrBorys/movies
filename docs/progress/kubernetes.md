# Containers and Kubernetes (P9) — progress

_Last updated: 2026-12-04 (P9.1–P9.3 done, commits `2b0c95a`, `c475504`, `3858e4a`; P9.4 done, run on kind by the owner) · Code and manifests are the source of truth. Plan and owner decisions: `docs/learning/current-phase.md`._

## Status

- **Image** (P9.1): `Dockerfile` + `.dockerignore`; one image for api / worker / migrate. Built, run, scanned by the owner.
- **Cluster** (P9.2): kind `deploy/kind/cluster.yaml`, 1 control-plane + 2 workers; stateful deps on the host.
- **Manifests** (P9.3): `deploy/k8s/` (kustomize), applied on kind by the owner: 2 API pods Ready on two nodes, worker consumers running, `/readyz`, movies list and knowledge-base search ok through host `:8080`.
- **Migrations Job** (P9.4): `deploy/k8s/{shared,app,migrate}` + `deploy/k8s/deploy.sh` — run on kind by the owner: Job `nothing to do`, app unchanged, rollouts ok.
- Not done: exercises under load (P9.5), in-cluster stateful deps (P9.6, optional).
- P10 (current phase): P10.0–P10.4 done 2026-12-07 — kind re-created, NetworkPolicy, Envoy Gateway, TLS with cert-manager + HTTP → HTTPS redirect, Envoy metrics; P10.5 canary and P10.6 edge timeouts / retries / rate limit done 2026-12-08 (sections below).

Who runs what: the assistant writes files and renders manifests offline (`kubectl kustomize`); docker, kind, kubectl against the cluster, trivy and kubeconform schema download run on the owner's machine (sandbox: no `~/.docker`, no `~/.kube`, TLS to raw.githubusercontent.com fails).

## Image (P9.1)

| Decision | Why | Failure mode / trade-off |
| --- | --- | --- |
| No build step, `.ts` shipped as is | Node 26 strips types at load; typecheck runs before the build | A type error is not caught by `docker build` |
| Base `node:26.13.1-bookworm-slim` pinned by index digest | Same OS/Node bits on every rebuild | Security fixes don't arrive by themselves: refresh the digest deliberately (`docker buildx imagetools inspect`) |
| `npm ci --omit=dev --ignore-scripts` | No registry code runs at build time (only `protobufjs` had a script: a version check) | A future native package would silently break at runtime |
| Delete `typescript` + `@typescript/*` after `npm ci` | `@qdrant/js-client-rest` declares `typescript` a required peer → npm installs it in prod; its runtime JS never imports it (checked). TS 7 native `tsc` = 15 HIGH (Go stdlib). `--omit=peer` doesn't help: also our devDependency, so the lockfile doesn't flag it peer-only | If qdrant ever imports it at runtime, startup fails (`ERR_MODULE_NOT_FOUND`) |
| Delete npm/npx/corepack in the runtime stage | Runtime never calls npm (all processes are `node <file>`); 25 of 32 node-pkg findings were npm's own modules | Hides, doesn't shrink: the bytes stay in the base layer (image 452 MB) |
| `USER 1000:1000` (numeric), files owned by root | `runAsNonRoot` can only verify a number; the process can't rewrite its code | — |
| Exec-form `CMD ["node","src/server.ts"]` | node is PID 1 and gets SIGTERM directly; `sh -c` would not forward it | — |
| `NODE_ENV` not set in the image | `production` requires `PG_SSL=verify-full` (env.ts) — per environment | — |
| No `HEALTHCHECK` (trivy DS-0026 LOW accepted) | Kubernetes ignores it, uses its own probes | — |
| Tracing not loaded by default | `--import ./src/instrumentation.ts` statically loads the OTel SDK; add it to the command when needed | — |
| `.dockerignore` allow-list | `.env*`, `.git`, docs, tests never reach the build context | A new runtime directory must be allow-listed |

Dependency fixes found by the image work (owner ran npm, 2026-12-04): `redis` was a devDependency reaching prod only via the deprecated stub `@types/redis` (`redis: "*"`) → moved to `dependencies` (`^6.4.0`, runtime 6.3.0 → 6.4.0); `ws` 8.22.1 → 8.23.1; unused `pdfjs-dist` (native `@napi-rs/canvas`) and `mammoth` removed.

### Scan results (trivy 0.77.0, HIGH+CRITICAL, owner, 2026-12-04)

| Target | First build | After fixes | Notes |
| --- | --- | --- | --- |
| debian 12.15 | 23 (22 H, 1 C) | 23 | C = zlib CVE-2023-45853 (minizip API, Debian `will_not_fix`); 4 Debian-fixed (libpam, libzstd1, zlib1g CVE-2026-85091) not yet in the base; rest in tools the app never runs |
| node-pkg | 32 (31 H, 1 C) | 7 (6 H, 1 C) | left: undici 7.29.1 ×4 (exact pin of the qdrant client), cross-spawn 7.0.6 ×2 incl. the C (Windows-only), ws ×1 (fixed after this scan by the bump; re-scan totals after the dependency changes not reported) |
| gobinary (`tsc`) | 15 H | 0 | — |

Base comparison (OS layer): `26-bookworm-slim` re-published 2026-12-01 has the same 23 / 10 unique CVEs as the pinned digest → no refresh now; `26-trixie-slim` (debian 13.8) 51 H / 14 unique (util-linux, sqlite, openssl) → **not cleaner, bookworm stays**. Trivy advisories checked for 0.77.0: the March 2026 supply-chain compromise affected only binary 0.69.4 (GHSA-69fq-xp46-6x23).

## Cluster (P9.2)

- 1 control-plane + 2 workers: kind keeps the control-plane taint when workers exist, so app pods use two nodes — enough for rolling updates across nodes, PDB vs `kubectl drain`, topology spread.
- Host `127.0.0.1:8080` → NodePort 30080 (fixed at creation). Not `kubectl port-forward`: it tunnels through the API server to one pod, useless for load tests.
- Image into nodes with `kind load docker-image` (no registry); node image = kind v0.33.0 default (not pinned, `LAB:`).
- From a pod, `host.docker.internal` reaches PG, Redis, RabbitMQ, Qdrant, Ollama (TCP check with our own image, owner).

## Manifests (P9.3)

Layout and every setting are commented in `deploy/k8s/**/*.yaml` (since P9.4: `shared/` component, `app/`, `migrate/`); the reasoning in short:

| Mechanism | Setting | Why / failure mode |
| --- | --- | --- |
| Config | `configMapGenerator` (`movies-config-<hash>`) | A value change changes the pod template → rollout; a plain ConfigMap changes silently. Old hashed ConfigMaps stay until deleted |
| Secret | `movies-secrets` created by the owner (`kubectl create secret`), never in git | No hash suffix → after a change `kubectl rollout restart` |
| Host deps | ExternalName Services `postgres`, `redis`, `rabbitmq`, `qdrant` → `host.docker.internal` | DNS CNAME only (no proxy, no endpoints). Stable names: P9.6 swaps a Service, not app config. HTTP clients send `Host: <service>` — **Ollama rejects that (403)** → `OLLAMA_URL=http://host.docker.internal:11434`, no Service |
| Rollout | api ×2, `maxSurge 1` / `maxUnavailable 0` | Never below 2 ready pods; if the new pod never gets Ready the rollout waits (old pods kept, `progressDeadlineSeconds` default 600) — seen live with a wrong Secret |
| Shutdown (api) | `SHUTDOWN_DELAY_MS=5000`, grace 30 s, no preStop | `/readyz` 503 at SIGTERM, keep serving 5 s while endpoints drop the pod; both preStop and the delay would add up against the 15 s force-exit |
| Shutdown (worker) | grace 50 s | Drain 25 s + abort grace, force-exit 40 s; shorter grace = SIGKILL mid-drain → redelivery instead of release |
| Probes (api) | startup + liveness `/healthz`, readiness `/readyz` | Liveness without dependency checks: a DB outage must not restart every pod |
| Probes (worker) | startup + liveness on `/metrics:3002` | Only proves the event loop; no worker health endpoint (`LAB:`) |
| Resources | api 250m/256Mi req, 512Mi mem limit; worker 100m/192Mi, 384Mi; **no CPU limits** | CFS quota throttles even with idle CPU. Numbers are a hypothesis until P9.5 |
| Availability | topology spread (ScheduleAnyway), PDB `minAvailable: 1` (api only) | PDB on a 1-replica worker would block every drain |
| Security | PSA `restricted` on the namespace; non-root, read-only root FS + `emptyDir` `/tmp`, `drop: [ALL]`, `RuntimeDefault` seccomp, no SA token, `enableServiceLinks: false` | The app writes no files (checked) |
| Image | `imagePullPolicy: Never` | A forgotten `kind load` fails fast instead of pulling someone else's `docker.io/library/movies` |

Bring-up findings (owner, 2026-12-04): placeholder `...` from the assistant's Secret command stored verbatim (`role "..." does not exist`); `PG_DATABASE` guessed from `.env.example` (`movies`) while the local DB is `nebula`; Ollama 403 (above); the hypothesis that RabbitMQ `guest` (loopback-only) fails from a pod was **wrong** — Docker Desktop proxies `host.docker.internal`, so the host sees loopback.

## Known issues / open

- API start failure is a raw stack trace (unhandled rejection from `start()`, `src/server.ts:152`), not a pino JSON line; the worker logs `Worker failed to start` properly.
- Prometheus scraping of pods: solved by the in-cluster agent (option B, below). Owner, 2026-12-05: `host.docker.internal:9090/-/ready` from a pod → 200 (a port published by a compose container is reachable too); applied on kind, `up{cluster="kind-movies"}` = 4 series, all 1 (2 api, worker, agent); `prometheus_remote_storage_samples_failed_total` 0. `npm run k8s:validate`: 7/7, 10/10, 6/6 valid.
- Resources unmeasured; image size after the dependency cleanup not reported.
- `.env.example` is the only documented env source; real values (DB name, users) live in the owner's `.env` and the cluster Secret.

## Migrations Job (P9.4)

Deploy = `deploy/k8s/deploy.sh` (`kubectl apply -k deploy/k8s` no longer exists): context guard (`kind-movies`, `KUBE_CONTEXT` override) → Secret present → delete previous Job → apply `migrate/` → poll the Job until `Complete` or `Failed` / 330 s → apply `app/` → `rollout status` api + worker.

| Decision | Why | Failure mode / trade-off |
| --- | --- | --- |
| Separate Job before the app (option A; not an init container, not a Helm hook) | One runner per deploy; a failed migration stops the deploy while the old pods keep serving | Needs a script for ordering. Init container: replicas race for the advisory lock (`advisoryLockMode: "fail"` → restarts), runs on every scale-out, a failed migration leaves all new pods in `Init` |
| `shared/` as a kustomize `Component` (namespace, external Services, `configMapGenerator`, `images`, labels) | The image tag and the ConfigMap hash are defined once: the Job migrates with the same image the Deployments roll out | Both overlays render the namespace + Services (applied twice = no-op) |
| Delete the old Job before apply | A Job's pod template is immutable: a new tag / ConfigMap hash cannot be applied over it | Between delete and the new Job there is no migration record in the cluster (logs: `ttlSecondsAfterFinished` 1 day otherwise) |
| Poll `Complete`/`Failed`, not `kubectl wait --for=condition=complete` | `wait` on a failed Job blocks until its timeout | — |
| `backoffLimit: 2`, `restartPolicy: Never`, `activeDeadlineSeconds: 300` | Retry is safe (one transaction per migration, applied ones skipped); covers `lock_timeout=5s`, a concurrent runner, PG restart. `Never` keeps each failed attempt's pod and logs | Bad SQL fails 3× and the deploy stops (intended). A long backfill does not fit in 300 s — it belongs in its own batched job |
| Migrations run while old pods serve | No downtime window | **Expand/contract only**: a destructive migration together with the code that stops using the column breaks the old pods during the rollout |

`app/` renders byte-identical to the pre-P9.4 `deploy/k8s` (diffed 2026-12-04) → applying it changes nothing in the running Deployments.

## Verification

- Assistant (P9.4): `kubectl kustomize` renders `migrate/` (namespace, ConfigMap, 4 Services, Job) and `app/` (10 objects, byte-identical to HEAD `3858e4a`'s render, same ConfigMap hash in both overlays); `bash -n deploy.sh`.
- Owner (P9.4): `npm run k8s:validate` 7/7 (migrate) + 10/10 (app) valid; `deploy.sh`: Job Complete (`No migrations to run!` / `up: nothing to do`), Deployments/Services/ConfigMap `unchanged`, PDB `configured` (unexplained: render is identical — check with `kubectl diff -k deploy/k8s/app`), both rollouts successful. Failure path (Job `Failed` → no rollout) not exercised.
- Owner: `npm run k8s:validate` before P9.4: 10/10 valid.
- Assistant: `npx tsc -p .` 0, unit suite 893/893 (+1 skipped) after the dependency changes; offline import check (every bare import of shipped code is a prod dependency); `kubectl kustomize deploy/k8s` renders 10 objects, same hashed ConfigMap referenced by both Deployments.
- Owner: build, run, `/healthz`/`/readyz`, `docker stop`, two trivy scans + base comparison, `npm run test:integration` (counts not reported), kind cluster + host reachability, `kubectl apply -k`, rollout, `/readyz`, `GET /v1/movies`, knowledge-base search, worker logs.

## Metrics from pods (P9.5 prerequisite, option B, 2026-12-05)

`deploy/k8s/monitoring/`: Prometheus **agent mode** in namespace `monitoring` discovers pods in `movies` (`kubernetes_sd_configs`, role `pod`), scrapes api (port `http`, `/v1/metrics`) and worker (port `metrics`, `/metrics`), and remote-writes to the host Prometheus (`--web.enable-remote-write-receiver` in `observability/compose.yml`). Applied separately: `kubectl --context kind-movies apply -k deploy/k8s/monitoring`.

| Decision | Why | Failure mode / trade-off |
| --- | --- | --- |
| In-cluster discovery (B), not a NodePort + static scrape (A) or kube-prometheus-stack (C) | Per-pod series (load split, rollout, restarts) are what P9.5 measures; A sees one Service, C hides the mechanism (Helm/operator) | One more component + RBAC |
| Agent + remote_write to the host, not federation | Push outward via `host.docker.internal`; federation needs a NodePort mapping → recreate the kind cluster. One datasource for Grafana and alerts | Receiver has no auth (`LAB:`); WAL in `emptyDir` → a host outage longer than the agent's lifetime is a gap |
| Role + RoleBinding in `movies` (pods get/list/watch), discovery limited to that namespace | Least privilege, no ClusterRole | Wrong RBAC = 0 targets + "forbidden" in the agent log, silently |
| Job names = host jobs (`movies-api`/`movies-worker`), `external_labels: cluster=kind-movies`, labels `pod`/`node`/`namespace` | Existing alerts, SLO rules and dashboards cover the pods without edits | Run host app **or** kind, not both: `sum by job` rules would mix them. Each rollout creates new `pod` series |
| `strategy: Recreate` | Two overlapping agents would write identical series twice (duplicate/out-of-order rejections) | Scrape gap during an agent update |
| hashed `configMapGenerator` for `prometheus.yml` | A config change recreates the agent (no reload of a mounted file) | — |

cAdvisor added in P9.5c (below). kube-state-metrics not added: OOMKilled reason and `restartCount` come from `kubectl get/describe`, restarts from `changes(nodejs_process_start_time_seconds)`; reconsider for HPA status dashboards (P9.5d).

## P9.5a Rolling update under load (plan approved 2026-12-05; runs pending)

Scenario `load/k6/rollout.ts` (`npm run k6:rollout`, `BASE_URL=http://127.0.0.1:8080` → NodePort): constant-arrival-rate reads (list = cached, by id = primary; ids from `setup`), default 100 req/s × 3 m, pass = `http_req_failed == 0` and `dropped_iterations == 0`; summary splits failures into connection-level (status 0) / 5xx / other with first/last failure time (s from start). `-e REUSE=0` = `noConnectionReuse`. Trigger ~30 s in: `kubectl --context kind-movies -n movies rollout restart deploy/movies-api` (same pod-template change as a new image tag, no build).

Two failure mechanisms (hypotheses): (1) new connections routed to a terminating pod before kube-proxy drops its endpoint — covered by `SHUTDOWN_DELAY_MS=5000`; (2) keep-alive: kube-proxy balances per TCP connection, so existing connections keep hitting the old pod until `server.close()` closes them — the delay does not help; a request racing the close of an idle connection fails, but Go's HTTP client (k6) retries idempotent requests on a reused connection, which may hide it for GET. Node's behaviour for keep-alive connections after `close()` not checked.

| Run | Config | Hypothesis | Result |
| --- | --- | --- | --- |
| R1 | current, keep-alive, `rollout restart` | 0 failures | **0 conn / 0 5xx** (owner, 2026-12-05); threshold failed on 7740 × 400 — not the rollout, see below. Redo after the fix |
| R2 | current, `REUSE=0`, `rollout restart` | 0 failures (5 s covers endpoint propagation) | **0 conn / 0 5xx**; same 7740 × 400. Connect time avg 0.36 ms (R1 ≈ 0) → no reuse confirmed. Redo after the fix |
| R1b | image `p9.1` → `p9.5` via `deploy.sh` (Job + rolling update), keep-alive | 0 failures from the rollout | **0 conn / 0 5xx** (owner, 2026-12-05). 1990 × 400 at 0.07–47.1 s = by-id requests still served by the old `p9.1` pods (the bug) until the last one left → the error stream doubles as the rollout timeline. Max latency 66 ms |
| R2b | `p9.5`, `REUSE=0`, `rollout restart` | 0 failures | **pass: 0 / 18001 failed**, 0 dropped, p99 4.2 ms, max 53 ms |
| R3 (optional) | `SHUTDOWN_DELAY_MS=0`, `REUSE=0` | connection failures → the delay is what makes R2 clean | — |
| R4 (optional) | `SHUTDOWN_DELAY_MS=0`, keep-alive | do Go retries hide them? | — |

Watch during a run: `kubectl -n movies get pods -w`; Prometheus `sum by (pod) (rate(http_requests_total{cluster="kind-movies"}[30s]))` (15 s scrape: coarse).

**Finding (R1/R2, 2026-12-05): the API rejected its own ids.** 7740 of 9000 by-id requests → 400, spread evenly over 0–180 s and identical in both runs (deterministic per id, not time). `movie-id-params.ts` used `z.uuid()`: Zod 4 checks RFC 9562 version/variant bits; seeded ids are `md5(...)::uuid` (any hex, which the PG `uuid` column accepts) → 134 / 1000 seeded ids accepted (7 of the 50 ids the scenario used). Ids created via POST (`gen_random_uuid()`, v4) pass, so earlier tests never hit it. Fix: `movieIdSchema = z.guid()` for the HTTP params and `review.requested.movieId` (otherwise a review job for a seeded movie would be dead-lettered by the worker); regression test `movie-id-params.test.ts`. The agent's `getMovie` keeps `z.uuid()` for now (fixture prompt hash; P8 open item). Summaries: `docs/perf/runs/2026-12-05T07-01-44-064Z-rollout-r1.json`, `...07-05-12-629Z-rollout-r2.json`.

**Conclusion (2026-12-05):** two rollouts (`deploy.sh` with a new image, `rollout restart`) under 100 req/s produced **zero connection errors and zero 5xx**, with keep-alive and with a new connection per request; latency max ≤ 66 ms. Limits of the evidence: GET only (Go's k6 client retries idempotent requests on a reused connection, so a keep-alive close race would be hidden — not measured); one run each; a strict R1 pass on the fixed image (`rollout restart`) not run separately. R3/R4 (`SHUTDOWN_DELAY_MS=0`) not run → that the delay is what makes R2 clean remains a hypothesis.

## P9.5b Kill a pod under load (owner runs 2026-12-05; `rollout.ts`, 100 req/s, keep-alive)

| Run | How | Result | Reading (hypotheses until logs/`error_code` are checked) |
| --- | --- | --- | --- |
| K1 | `kubectl delete pod --grace-period=0 --force` (api pod) | **0 / 18000 failed**; max latency 109 ms | The pod object disappears at once → endpoints update before the process stops; the kubelet still sends SIGTERM, so the app's own shutdown ran (not confirmed: exit code / "Graceful shutdown timed out" in the pod log not checked). 109 ms max may be a hidden retry on a reused connection |
| K2 | crash: `kill -9` of the node process from the kind node (`crictl inspect` → pid) | **2 connection errors** at 40.85–40.89 s, 0 5xx; max latency 47 ms | Requests on keep-alive connections to the killed process fail; few because at 100 req/s × ~1.5 ms only a few VUs/connections are active. New connections into the dead pod (refused until the kubelet marks it not ready) did not show up — with keep-alive almost none are opened. `error_code`, `RESTARTS`, restart duration not reported |

| K2b | crash as K2, `REUSE=0` (new connection per request) | **0 / 18000 failed**; max latency 61 ms, max connect 11.8 ms | **Unconfirmed: the kill itself was not verified** (no `RESTARTS`/exit 137 reported; an empty `$CID`/`$PID` would make `kill -9` a no-op). If it did restart, the expected refused-connection window (kill → kubelet not-ready → endpoint removed) was below the 20 ms request spacing per pod, or Docker Desktop's port proxy masks it — unchecked. **Open (deferred by the owner 2026-12-05):** `kubectl -n movies get pods -o custom-columns=...restartCount,lastState.terminated.exitCode/finishedAt,state.running.startedAt` or `changes(nodejs_process_start_time_seconds{cluster="kind-movies",job="movies-api"}[1h])` for the 08:16–08:19 UTC run; if no restart → repeat with `echo "$CID $PID"` before the kill |

Contrast with P9.5a: graceful paths (rollout, force delete) 0 errors; a crash loses what is in flight on the dead process's connections. A slow endpoint would be needed to lose requests that are mid-processing (not run).

## P9.5c Memory: cAdvisor, baseline, OOMKill (steps 1–4 approved 2026-12-05)

Step 1 (done 2026-12-05; owner: applied on kind, `up{job="kubelet-cadvisor"}` 3/3 = 1 — the kind kubelet accepts the ServiceAccount token): job `kubelet-cadvisor` in the agent — `role: node` → kubelet `https://<node>:10250/metrics/cadvisor`, ServiceAccount token, `insecure_skip_verify` (kind kubelet cert is self-signed, `LAB:`), ClusterRole `prometheus-agent-kubelet` (`nodes` get/list/watch, `nodes/metrics` get; not `nodes/proxy`, which also reaches exec/attach). `metric_relabel_configs` keep 8 series families (working set, rss, cache, memory limit, OOM events, CPU usage, CFS periods/throttled) and namespaces `movies`/`monitoring` only.

Why cAdvisor: the OOM killer acts on the cgroup (limit vs `container_memory_working_set_bytes`, which includes active page cache and non-heap memory), not on the RSS or V8 heap the app reports (`nodejs_process_resident_memory_bytes`, `nodejs_nodejs_heap_*`). The exercise compares the three.

Planned: step 2 baseline (idle / 100 / 400 req/s) → step 3 a too-low limit in a rollout (expect `OOMKilled` → `CrashLoopBackOff`, rollout stalls on `maxUnavailable: 0`, old pods keep serving, 0 errors under k6) → step 4 limit just above idle + load (which fires first: kernel OOMKill, exit 137, or V8 heap OOM, exit 134 — Node's heap limit vs cgroup limit in v26 not checked). Limits in steps 3–4 are temporary, not committed.

Step 2 baseline (owner, 2026-12-05; `rollout.ts` reads, list cached + by id; max over each 3-min window, per api pod):

| Window | api working set | api CPU (avg cores/pod) | worker working set | k6 p99 / max |
| --- | --- | --- | --- | --- |
| idle | 84 MiB | 0.01 | 69 MiB | — |
| 100 req/s (50/pod) | 87–88 MiB | 0.04 | 69 MiB | 7.6 / 63 ms, 0 failed |
| 400 req/s (200/pod) | 89–91 MiB | 0.06–0.07 | 69 MiB | 5.6 / 85 ms, 0 failed |

V8 `heap_size_limit` in an api pod with `limits.memory: 512Mi`: **268 MiB** (≈ 52% of the cgroup limit → Node 26 sizes the heap from the container limit). CFS throttling series are absent: no CPU limit = no CFS quota, so there is nothing to throttle (decision P9.3). Process RSS / V8 heap used: the first query used unprefixed names — the app registers default metrics with `prefix: "nodejs_"` (`nodejs_process_resident_memory_bytes`, `nodejs_nodejs_heap_size_used_bytes`, `nodejs_process_start_time_seconds`); re-query pending. Only the cached/primary read path was measured: RAG, agent and review endpoints may allocate far more (not measured).

Step 3 bad limit in a rollout (owner, 2026-12-05 09:07–09:11 UTC): `kubectl set resources deploy/movies-api -c api --requests=memory=48Mi --limits=memory=48Mi` under `rollout.ts` 100 req/s × 4 m, then `rollout undo`. k6: **0 / 24001 failed**, 0 dropped, p99 7.7 ms, max 277 ms — a broken rollout caused no outage (`maxUnavailable: 0` kept both old pods). **Not recorded (deferred by the owner):** termination reason / exit code (OOMKilled 137 vs V8 heap OOM 134), restart count, whether `rollout status` timed out, the 277 ms max. The crashed pod is gone after the undo; what can still be checked afterwards: `sum(increase(container_oom_events_total{namespace="movies",container="api"}[15m]))` at 09:11 UTC (0 would mean V8 died first, not the kernel), `kubectl -n movies rollout history deploy/movies-api`.

Right-sizing (option A, owner 2026-12-05; step 4 skipped: no allocation-heavy endpoint on the measured path): api `requests` cpu 250m → **100m**, memory 256Mi → **128Mi**; `limits.memory` 512Mi → **256Mi** (hypothesis: RAG/agent/review not measured). Worker unchanged (ingestion memory not measured). Applied by `deploy.sh` under `rollout.ts` 100 req/s: **0 / 18001 failed**, p99 6.9 ms, max 197 ms. V8 heap limit at 256Mi not reported.

## P9.5d HPA on CPU (plan approved 2026-12-05; applied and run by the owner 2026-12-05)

- `deploy/k8s/metrics-server/`: upstream `components.yaml` v0.9.1 **vendored unmodified** (sha256 in the kustomization), one patch `--kubelet-insecure-tls` (kind's self-signed kubelet certs, `LAB:`). Upstream: kube-system, own RBAC (`nodes/metrics`, pods/nodes read, auth delegation), APIService `insecureSkipTLSVerify: true` (`LAB:`). Applied separately; `k8s:validate` renders it.
- `deploy/k8s/app/hpa.yaml`: `autoscaling/v2`, min 2 / max 4, CPU `averageUtilization: 50` of the 100m request (= 50m per pod), `behavior` defaults (scale-up immediate, scale-down 300 s window).
- `api.yaml` without `replicas` (the HPA owns the count). One-time migration: `kubectl apply edit-last-applied` to drop `spec.replicas`, otherwise client-side apply deletes the field and the Deployment falls to 1 replica until the HPA reacts.
- `load/k6/hpa-stairs.ts` (`npm run k6:hpa`): `ramping-arrival-rate`, `STAGES` default `100:2m,400:4m,800:4m,100:6m` (10 s ramps), pass = 0 failed, 0 dropped.

Expectation (from the P9.5c baseline, ~0.035 cores per 100 req/s per pod): 100 req/s ≈ 35% → 2 pods; 400 req/s ≈ 140% with 2 pods → desired ⌈2 × 140/50⌉ = 6 → capped at **4**; scale-in to 2 about 5 min after the load drops. Risks: 800 req/s through Docker Desktop's port proxy untested (dropped iterations = generator limit); if the laptop's CPU is the bottleneck, more pods add no throughput. Custom-metric HPA (RPS / queue depth) needs prometheus-adapter (the in-cluster agent has no query API) — separate step.

Run h1 (owner, 2026-12-05, default stairs): **HPA scaled to 4 replicas, k6 reported no failed requests** (owner's words). **Evidence missing:** the k6 summary JSON is not in `docs/perf/runs/` (run from another directory or the run did not finish the summary), and the HPA timeline was not shared → not measured: at which step and after how many seconds the HPA scaled out, the scale-in time, latency per step, dropped iterations at 800 req/s, `kubectl top` vs cAdvisor. Whether the first `deploy.sh` after removing `replicas` dropped to 1 pod: not reported.

## P10.0 Cluster re-creation (owner, 2026-12-07)

`deploy/kind/cluster.yaml`: second mapping 127.0.0.1:8443 → 30443 (HTTPS from P10.3), node image pinned `kindest/node:v1.36.4@sha256:099e…` (Envoy Gateway v1.9 is tested on k8s 1.33–1.36). Re-created with `kind delete/create`, `kind load docker-image movies:p9.5`, namespace + Secret, `apply -k` monitoring + metrics-server, `deploy.sh`.

- Nodes: 3 × Ready, `v1.36.4` (owner output).
- Bring-up failures (both in the hand-typed Secret, not in manifests or network):
  1. `PG_PRIMARY_USER` = the literal placeholder `<real>` from the assistant's command → `role "<real>" does not exist` (`28000`) in all 3 migration attempts (`backoffLimit: 2`), app not rolled out — `deploy.sh` stopped as designed. Same mistake as the P9 bring-up (`...`). The error proves the network path pod → ExternalName `postgres` → `host.docker.internal` → host PG works.
  2. `RABBITMQ_URL` with a stray prefix (`aaaaamqp://…`, typed blind under `read -s`) → worker crash at startup (`rabbitmq.ts` fail-fast), `rollout status` timeout; the API was unaffected (it never connects to the broker). Fixed with a URL built from user + `encodeURIComponent(password)`.
- Mitigation: `deploy.sh` checks the Secret's shape before step 1 (PG keys present, no empty / `<…>` / `...` / whitespace values, `RABBITMQ_URL` starts with `amqp(s)://`); values decoded into variables, never printed. Tested with a stub `kubectl` (good / placeholder / missing+whitespace); not yet run against the cluster.
- Stale series: right after the re-creation Prometheus still showed `up=1` for the old cluster's api/worker pods (same `cluster` label, same pod CIDR; a dead agent sends no staleness markers → last sample visible for the 5 min lookback). Hypothesis, not checked with `timestamp(up)`.
- Smoke `rollout.ts` 100 req/s × 30 s against NodePort :8080: **0 / 3002 failed**, 0 dropped, p95 3.3 ms, p99 6.1 ms, max 36 ms (`docs/perf/runs/2026-12-07T07-06-41-366Z-rollout-p10-0-smoke.json`).
- After the final deploy (owner, reported with the P10.1 data collection): `/readyz` 200, HPA `cpu: 7%/50%`, api 2 replicas on different workers, worker 1/1; `up{cluster="kind-movies"}` 4 × 1 and cAdvisor 3 × 1 were confirmed only in P10.1, with the policies applied.

## P10.1 NetworkPolicy (plan approved 2026-12-07; applied and run by the owner 2026-12-07)

`deploy/k8s/shared/network-policies.yaml` (in the shared component → the migration Job already runs under it; `deploy.sh` unchanged): `default-deny` (Ingress + Egress, all pods), `allow-dns` (→ `kube-system`/`k8s-app=kube-dns`, 53 UDP+TCP), per-process egress to `192.168.65.254/32` only on the ports the process uses — api 5432/6379/6333/11434 (no broker), worker 5432/5672/6333/11434 (no Redis), migrate 5432 — ingress api :3000 from `prometheus-agent` + `172.18.0.0/16` (kind nodes), worker :3002 from `prometheus-agent` only.

| Decision | Why | Cost / failure mode |
| --- | --- | --- |
| `ipBlock 192.168.65.254/32` for host deps | Policies match IPs; ExternalName = CNAME only (measured: all four names → this address, IPv4 only) | Docker Desktop detail, not a contract (`LAB:`): if it changes, every dependency times out. Production: in-cluster deps by label, egress gateway, FQDN policies (not in kindnet) |
| Ports per process, not "host open" | Least privilege from `src/server.ts` / `src/worker.ts` | A new dependency of a process needs a policy change (fails as a timeout, not as a clear error) |
| api ingress from `172.18.0.0/16`, not node IPs | NodePort traffic is SNATed by kube-proxy to the receiving node's IP; node IPs change on re-creation | Any container on the docker network `kind` may reach the api; pod IPs (`10.244.x`) are outside the block. P10.2 replaces it with the Envoy pods |
| Policies in `shared/` | Cannot be forgotten; the Job migrates under the same network rules | api/worker policies are applied (no-op) in the migrate step |

Verification (owner, 2026-12-07):
- `kubectl apply --dry-run=server`: 7 policies admitted; `k8s:validate` 14/18/8/9 valid.
- `deploy.sh` under the policies: migration Job Complete (DNS + new PG connection allowed).
- `/readyz` 200 through 127.0.0.1:8080: api pods run on the workers, the entry is the control-plane → source = control-plane IP (SNAT hypothesis confirmed).
- **Deny:** busybox in `default` → `movies-api.movies:3000/healthz` and worker pod `:3002` → timeout. From an api pod: `192.168.65.254:5432` OPEN; `:5672`, `:9090`, `1.1.1.1:443` → timeout (dropped by the policy, not `ECONNREFUSED` from the host).
- `rollout restart` api + worker under the policies (fresh DNS + connections, not conntrack-established ones): worker logs PostgreSQL + RabbitMQ connected, both consumers started; `up{cluster="kind-movies"}` 4 × 1 with the new pods, cAdvisor 3 × 1.
- k6 `rollout.ts` 100 req/s × 30 s: before the restart **0 / 3001 failed**, p99 3.5 ms (`2026-12-07T07-26-02-995Z-rollout-p10-1-netpol.json`); after the restart **0 / 3001 failed**, p99 3.4 ms (`2026-12-07T07-29-13-311Z-rollout-p10-1-netpol.json`). P10.0 without policies: p99 6.1 ms (one run each — no overhead claim).
- **Not checked:** whether conntrack-established connections survive a newly applied deny (the restart side-stepped it); Qdrant/Ollama/Redis egress from fresh pods by a request (startup connects to PG/Redis/RabbitMQ only; RAG not exercised).

## P10.2 Envoy Gateway (plan approved 2026-12-07; applied and run by the owner 2026-12-07)

Files: `deploy/k8s/platform/install.sh` (Envoy Gateway v1.9.4 `install.yaml`: pinned URL, sha256 `0581247f…051d` = GitHub's asset digest, `apply --server-side --field-manager=movies-platform-install`, wait for `deploy/envoy-gateway`), `deploy/k8s/gateway/` (applied separately: namespace `gateway` (PSA restricted, no pods), GatewayClass `envoy`, EnvoyProxy `movies-proxy`, Gateway `movies` with `allowedRoutes` = `movies` only, HTTPRoute `movies/movies-api` → `movies-api:3000`), api Service → `ClusterIP`, `api-ingress` from `prometheus-agent` + the Envoy pods of `gateway/movies` only, `k8s:validate` + gateway overlay (`-ignore-missing-schemas`).

| Decision | Why | Cost / failure mode |
| --- | --- | --- |
| Gateway + EnvoyProxy in `gateway`, HTTPRoute in `movies` | Gateway API role split: platform owns the entry point, the app owns its route; same-namespace backend → no ReferenceGrant | One more namespace; `allowedRoutes` must list every app namespace |
| Fixed NodePort via `envoyService.patch` (StrategicMerge, key `port: 80`) | No `nodePort` field in EnvoyProxy; host mappings point at fixed node ports | A future EG that builds the Service differently → patch silently no-op → random nodePort, :8080 dead |
| `externalTrafficPolicy: Cluster` (EG default `Local`) | The host mapping lands on the control-plane, which runs no Envoy pod; `Local` drops it there | Client IP lost (SNAT); one extra node hop |
| Temporary 30443 for HTTP, then cutover | Verify Envoy end-to-end while :8080 still served the old path | A short gap at the cutover (node ports are cluster-unique) |
| Policy: add Envoy source before the cutover, drop the kind nodes after | Additive first → no window where Envoy is denied | — |

Findings:
- `kubectl apply --dry-run=server -k deploy/k8s/gateway` on a fresh cluster fails with `namespaces "gateway" not found`: dry-run creates nothing, so objects in a new namespace can't be checked. EnvoyProxy/Gateway were first validated by the real apply. Later dry-runs work (namespace exists).
- Proxy: 1 pod `2/2` (envoy + shutdown manager) in `envoy-gateway-system`; Service `envoy-gateway-movies-<hash>` NodePort — the patch took effect (80:30443, then 80:30080). No `server: envoy` header in the response (not added by EG's default config, not investigated).
- HTTPRoute `Accepted=True`, `ResolvedRefs=True`; GatewayClass `Accepted`, Gateway `Programmed`.

Verification (owner, 2026-12-07):
- `install.sh`: sha256 OK, controller Available, CRD `bundle-version` v1.6.1; `k8s:validate` 14/18/8/9 valid + gateway 1 valid / 4 skipped (CRDs).
- Step c, Envoy on :8443 while :8080 still hit the api NodePort: `/readyz` 200 on both; k6 `rollout.ts` 100 req/s × 30 s via Envoy **0 / 3002 failed**, p99 5.0 ms (`…08-25-13-886Z-rollout-p10-2-envoy-temp.json`).
- Step d, cutover (`deploy.sh` → api ClusterIP, then `apply -k deploy/k8s/gateway` → 30080), measured two ways at once:
  - new connection every ~0.2 s (`curl /readyz`): 200 until 10:32:07 local, 6 × `000` (refused, not timeouts), 200 from 10:32:09 → **gap ≈ 2 s for new clients**;
  - k6 keep-alive 100 req/s × 3 m: **0 / 18001 failed**, p99 5.7 ms, max 93 ms (`…08-34-41-984Z-rollout-p10-2-cutover.json`).
  - Interpretation (hypothesis, check with Envoy metrics in P10.4): k6's connections were opened before the cutover; their conntrack DNAT entries outlived the NodePort rules, so k6 kept talking to the api pods directly, bypassing Envoy. **A keep-alive load test hides a cutover gap that new clients see.**
  - :8443 → `000` after the cutover (port moved).
- Step e, `api-ingress` without `172.18.0.0/16`: `/readyz` on :8080 → 200 (only Envoy may reach the api now, so the path is proven); busybox in `default` → api :3000 BLOCKED; k6 fresh connections via Envoy **0 / 3002 failed**, p99 8.7 ms, max 29 ms (`…08-40-43-775Z-rollout-p10-2-via-envoy.json`; single run, p99 noise not analysed).
- **Not reported:** `up{cluster="kind-movies"}` after step e; `get svc movies-api` (ClusterIP) output.
- **Open:** `poddisruptionbudget.policy/movies-api configured` on every `deploy.sh` although the PDB is unchanged — cause unknown; check with `kubectl diff -k deploy/k8s/app`.

## P10.3 TLS (plan approved 2026-12-07; applied and run by the owner 2026-12-07)

Files (commits `2588033` a–b, `50e0307` c, `8213cad` d-fix): `deploy/k8s/platform/install.sh` + cert-manager v1.21.3 (`cert-manager.yaml`, sha256 `c04a5129…5c74`, same server-side apply, waits for `cert-manager`, `-cainjector`, `-webhook`); `deploy/k8s/gateway/pki.yaml` — Issuer `selfsigned` → Certificate `movies-ca` (isCA, ECDSA P-256, 10 y) → Issuer `movies-ca` → Certificate `movies-tls` (SAN `localhost`, `127.0.0.1`; 90 d; `rotationPolicy: Always`), all in `gateway`; Gateway listener `https` 443 `Terminate` (`movies-tls`, routes from `movies`); EnvoyProxy patch 443 → NodePort 30443 (host :8443); listener `http` `allowedRoutes: Same` with the platform route `gateway/http-to-https` (`RequestRedirect` https, port 8443, 301); app HTTPRoute on `https` only; `npm run k6:rollout` / `k6:hpa` → `https://127.0.0.1:8443` + `--insecure-skip-tls-verify`.

| Decision | Why | Cost / failure mode |
| --- | --- | --- |
| Local CA (selfsigned → CA → leaf), not a self-signed leaf | Client trusts the CA once; the leaf rotates without client changes | CA key in a plain Secret (`LAB:`); anyone with `get secrets` in `gateway` can mint certs |
| Explicit Certificate, not cert-manager's gateway-shim | Shim derives SANs from listener hostnames; ours has none (127.0.0.1) | SANs maintained by hand in `pki.yaml` |
| Namespaced Issuers in `gateway` | CA usable only there; listener Secrets must be in the Gateway's namespace anyway | — |
| Redirect port 8443 (host port), 301 | Location must point where the client connects; standard channel = 301/302 | 301 may turn POST into GET without body; no HSTS (local CA) |
| App route on both listeners first, then redirect | HTTPS verified while :8080 still served (no gap) | Short 404 window on :8080 at the switch (not measured) |
| Complete ports in the Service patch (name, protocol, targetPort, nodePort) | Finding 2 below | Port name `https-443` assumed to match EG's; a mismatch is overridden by the patch |

Verification (owner, 2026-12-07; k6 `rollout.ts` 100 req/s × 3 m via `https://127.0.0.1:8443`; p99/max over all phases):

| Run | Result | File |
| --- | --- | --- |
| b: HTTPS, app route on both listeners | **0 / 18001 failed**, p99 5.6 ms, max 110 ms | `…09-08-48-640Z-rollout-p10-3-https.json` |
| c: after redirect + route on `https` only | **0 / 18001 failed**, p99 5.1 ms, max 35 ms | `…09-18-58-385Z-rollout-p10-3-redirect.json` |
| d1: `kubectl -n gateway delete secret movies-tls` under load | **8 × 5xx / 18001**, all within 70 ms (09:22:14.25–14.32Z), 0 connection errors | `…09-25-08-448Z-rollout-p10-3-rotation.json` |
| d2: in-place renewal (status condition `Issuing=True`, what `cmctl renew` does) | **0 / 18001 failed**, p99 7.5 ms, max 61 ms | `…09-40-00-456Z-rollout-p10-3-renew.json` |

Also reported OK by the owner (outputs not recorded): both Certificates Ready, listeners Programmed; `openssl s_client` issuer/SAN; `curl --cacert` 200, without it exit 60; `curl -si http://127.0.0.1:8080/...` 301 with `Location: https://127.0.0.1:8443/...`; after d2 a new serial and no Envoy pod restart; after the d-fix the Service shows both ports and no `Required value` in the controller log.

Findings:
1. **Deleting the certificate Secret ≠ rotating it.** Controller log: 09:22:14.233 `failed to process TLS SecretRef ... Secret "movies-tls" not found` → listener `https` translated without a certificate; requests on existing keep-alive TLS connections got 5xx from Envoy (status code not captured — the access-log grep returned nothing); 09:22:14.303 the reissued Secret (`movies-tls-2`) was processed → recovered. The window was ~70 ms only because cert-manager reissued immediately; with cert-manager down, HTTPS would stay broken until a Secret exists. A real renewal overwrites the Secret in place (d2: 0 failed). Api pods were not involved (0 restarts, age 124 m).
2. **Service patch entries must be complete ports.** In the same window EG built the proxy Service from the `http` listener only; the bare `{port: 443, nodePort: 30443}` entry was added as an unnamed port → `spec.ports[1].name: Required value`, Service update rejected (old Service kept → no extra impact). On a fresh install with the certificate not yet issued the proxy Service could not be created at all (:8080 down too — inferred, not reproduced). Fixed in `8213cad`.
3. A keep-alive load test only sees in-flight effects; new TLS handshakes during d1/d2 were not measured separately (no `curl` loop this time).

- **Not verified:** the Envoy status code of the d1 5xx; Envoy reloads the certificate via SDS (inferred from no restart + new serial); the 404 window on :8080 during step c; fresh-install behavior of finding 2.

## P10.4 Envoy metrics (plan approved 2026-12-07; done 2026-12-07, run by the owner)

Files (`cecbdb6`): `deploy/k8s/monitoring/rbac.yaml` (Role + RoleBinding: pods get/list/watch in `envoy-gateway-system`), `deploy/k8s/monitoring/prometheus.yml` job `envoy` (discovery by `owning-gateway-{namespace,name}=gateway/movies` + port `metrics`, path `/stats/prometheus`; keep-list of edge metrics; Envoy's own clusters `xds_cluster`/`prometheus_stats`/`gateway/movies` and connection managers `admin`/`eg-*` dropped).

Facts from the proxy pod (owner, 2026-12-07; Envoy 1.39.6 distroless, EG v1.9.4): port 19001 `metrics` is a static listener that proxies only `GET /stats/prometheus` to the admin port 127.0.0.1:19000; annotations `prometheus.io/*` present (not used); `use_all_default_tags: true`; **`enableDeferredCreationStats: true`** — stats created on first use, so a missing Envoy series ≠ 0 and the first increment can be invisible to `rate()`. Raw output 2298 series / 513 names. Connection-manager prefixes `http-10080`, `https-10443` (+ `admin`, `eg-ready-http`, `eg-stats-http`); app cluster `httproute/movies/movies-api/rule/0` (one cluster per HTTPRoute rule). `envoy_server_days_until_first_cert_expiring` = 89, `envoy_listener_ssl_handshake{envoy_listener_address="0.0.0.0_10443"}` 111, `..._ssl_connection_error` 1 (probably the P10.3 `curl` without `--cacert` — unverified).

Verification:
- b (owner): agent re-rolled with the new ConfigMap; `up{job="envoy"}` 1, prefixes after filtering only `http-10080`/`https-10443` (reported OK; series count after filtering not recorded).
- c, Q1 "does all external traffic pass Envoy" (owner, `npm run k6:rollout -- -e RUN_LABEL=p10-4-q1`, 100 req/s via HTTPS): in one Graph evaluation A = Envoy downstream rq on `https-10443`, B = Envoy upstream rq to the app cluster, C = app `http_requests_total` without probes — **all three ≈ 100/s** mid-run; per pod 50.5 / 49.9 (least_request). Downstream rq/cx over 1 m = `+Inf` (no new client connections: keep-alive). A first, separately-timed read gave B = 84.7 — explained by query timing (window over the ramp), not reproduced in the joint query. k6 **0 / 18001 failed**, p99 6.6 ms (`…14-38-15-860Z-rollout-p10-4-q1.json`). **Not recorded:** `envoy_cluster_upstream_cx_active` range (a single read showed 1 with two pods receiving traffic — unexplained).
- d, Q2 "which 5xx are Envoy's own" (owner): k6 under load + one `curl` 404 (nonexistent movie id) + `kubectl -n gateway delete secret movies-tls` at 14:52:07.115Z. k6 **10 × 5xx / 18000** at 65.59–65.68 s (≈ 14:52:07.3Z, ~90 ms window; `…14-54-01-738Z-rollout-p10-4-q2.json`). `increase(...[5m])` after the run: downstream (`https-10443`) 2xx ≈ 18938, 4xx ≈ 2.0, **5xx ≈ 10.5**; upstream (app cluster) 2xx ≈ 18772, 4xx ≈ 1.3, **no 5xx series at all** (deferred stats: the series would exist after the first upstream 5xx) → **all 10 were Envoy's own replies, the api returned none.** Downstream 4xx 2 vs upstream 1.3: extrapolation noise or one Envoy-local 4xx — not resolved.
- d, code of the local reply — re-run with the access log streamed to a file (`kubectl logs -f ... | grep -v '"response_code":200,'`), Secret deleted again: k6 **7 × 5xx / 18000** at 47.53–47.59 s (`…15-05-15-299Z-rollout-p10-4-q2-log.json`); log: **7 × `503`, `response_flags` `NC`, `response_code_details` `cluster_not_found`, `upstream_host` null** — exactly the k6 count. Closes the P10.3 open item "status code of the d1 5xx".
  - Interpretation (hypothesis, not checked in EG source): with the Secret missing, EG translates the `https` listener as invalid and stops emitting the cluster that only its route used; Envoy applies the CDS removal while the old route config (or in-flight streams on existing HTTP/2 connections) still points at it → 503 NC until the reissued Secret restores both. Not a make-before-break update.

- e, Q3 "TLS as the edge sees it" + dashboard + alert (`469f4f2`; owner): Grafana row "Edge — Envoy (P10)" in `movies-api.json` (requests by class to clients vs from the api, Envoy-local 5xx, p99 client side vs Envoy → api, connections + TLS handshakes/errors, days until first cert expiry); alert `EnvoyCertExpiringSoon` (`observability/prometheus/rules/envoy.rules.yml`, runbook in `docs/progress/observability.md`). k6 under in-place renewal + one `curl` without `--cacert` + one with it: **0 / 18001 failed**, p99 8.5 ms, max 57 ms (`…19-50-03-392Z-rollout-p10-4-q3.json`). Reported OK by the owner without values: rule loaded and inactive, panels show data, TLS errors +1 for the untrusted `curl`, days value around the renewal.
  - Assistant: `promtool check rules` + `promtool test rules` (envoy: 4 cases; all 5 rule test files pass); dashboard JSON parses, diff is insert-only.
  - Threshold 20, not 30 (plan corrected): cert-manager renews `movies-tls` at 30 d left, so 30 is the normal low point; < 20 = renewal failing ~10 days. Measured at Envoy, not cert-manager: a renewed Secret that Envoy never loads still fires. Gaps: no target-down/`absent()` alert for job `envoy` (`LAB:`); that the metric also covers Envoy's xDS client certificate is assumed.
  - promtool: a gauge sampled less often than the 5 m lookback is stale between samples (alert resets) → rule tests use 1 m intervals.

Findings (P10.4):
1. **`kubectl logs` loses the access log under load.** The earliest line available at ~15:00 was `start_time` 14:53:17.725Z — the drill at 14:52:07 was already rotated away (kubelet rotates container logs by size; `kubectl logs` reads only the current file). ~100 req/s of JSON access log (~800 B/line, estimate) fills the default 10 MiB in ~2 min (default not checked). This is also why the P10.3 grep found nothing. Evidence must be streamed (`logs -f`) during a drill or shipped to a log store (the collector → Elasticsearch path of P6 does not cover cluster pods yet).
2. **k6 → Envoy is HTTP/2** (ALPN over TLS; access log `protocol: HTTP/2`); P10.2 runs over plain HTTP were HTTP/1.1. Connection counts and the "keep-alive hides a cutover" result of P10.2 are therefore not comparable with HTTPS runs.
3. Access-log fields confirm earlier assumptions: `requested_server_name` null (no SNI for 127.0.0.1, certificate still served); `downstream_remote_address` / `x-forwarded-for` = kind node IP `172.18.0.3` (client IP lost, `externalTrafficPolicy: Cluster`); `upstream_host` = pod IP:3000 (EDS, not the ClusterIP).

## P10.5 Canary (plan approved 2026-12-08; steps a–c run by the owner 2026-12-08, step d deferred)

Files: `deploy/k8s/shared/network-policies.yaml` + `deploy/k8s/monitoring/prometheus.yml` (a, `a6e9cd1`), `deploy/k8s/canary/` + header rule in `deploy/k8s/gateway/http-route.yaml` (b, `8f6dbf7`), weighted backendRefs on rule 0, resting weight 0 (c, `ace60b0`).

Design (decisions in `docs/learning/current-phase.md` → P10.5):
- Canary pods have their own `app.kubernetes.io/component: api-canary` (+ informational `track: canary`), Deployment `movies-api-canary` ×1 + Service `movies-api-canary`. Not `component: api` + an extra label: the stable Deployment (immutable selector), Service, HPA, PDB and topology spread all select `{name: movies, component: api}` and would include the canary (traffic outside the route weights, HPA averaging canary CPU, PDB counting it).
- NetworkPolicies `api-ingress`/`api-egress` select `component In (api, api-canary)`. The agent scrapes both into job `movies-api` (existing alerts/SLOs count canary errors) with label `track` = `stable`|`canary`.
- Routing: rule 0 = weighted backendRefs (stable 90 / canary N), rule 1 = header `x-canary: always` → canary only. The header rule is appended, not prepended: precedence is by match specificity, and EG names Envoy clusters by rule index, so stable keeps `rule/0` and its stats. Resting state in git: canary weight 0; a drill switches the weight with `kubectl patch` (JSON patch on `/spec/rules/0/backendRefs/1/weight`).
- Order: canary Ready before its backendRef carries weight; weight 0 before deleting the canary.

Verification (owner, k6 `rollout.ts` 100 req/s via HTTPS):
- a: policies show the `In (api, api-canary)` selector; `count by (track) (up{job="movies-api"})` = stable 2; all kind targets up; k6 **0 / 18001** during `deploy.sh` + agent re-roll (`…06-09-05-002Z-rollout.json`). Old api series without `track` went stale after the agent restart (label set changed → one gap per series).
- b: canary `1/1 Running`, route `Accepted` on `https`; k6 on stable **0 / 18001** during both applies (`…06-17-27-574Z-rollout.json`); `curl -H 'x-canary: always'` → 200 from the canary pod (its request log); `envoy_cluster_upstream_rq_total{envoy_cluster_name="…/rule/1"}` = 21 = the header requests sent.
- c: weights 90/10 applied under k6 → 0 failed (second run **0 / 18000**, `…07-21-30-958Z-rollout.json`). Per-track share of `http_requests_total` without probes and `/v1/metrics` plateaus at **≈ 0.9 / 0.1** on the graph.

Findings (P10.5):
1. **Weighted backendRefs of one rule = ONE Envoy cluster.** `rule/0` has `envoy_cluster_membership_total` = 3 (2 stable + 1 canary pod); no per-backend cluster. Envoy stats cannot split by version → the split and per-version errors are read from app metrics by `track` only. How EG encodes the weights (locality weights vs endpoint weights) not checked (`egctl config` not run).
2. **Kubelet probes are counted in `http_requests_total`** (idle canary: 36 requests / 2 min = `/readyz` every 5 s + `/healthz` every 10 s; not in the request log, `UNLOGGED_PATHS`). Split and error-ratio queries must exclude `route=~"/healthz|/readyz|/v1/metrics"`, otherwise a low-traffic canary is dominated by probes.
3. **Short-window split readings mislead.** 7.3 % from a `[1m]` window that straddled the apply; 11.8 % from an `increase[2m]` evaluated after k6 had ended (≈ 30 s of traffic in the window). Per-series extrapolation + unaligned 15 s scrapes add error beyond the binomial ±0.4 % → read the plateau of a range graph, or a window fully inside the run.
4. **Stale route parent.** `movies-api` status still lists parent `http` (`Accepted=False NotAllowedByListeners`, `observedGeneration` 2 vs generation 4) from P10.3 step b, when the route was attached to both listeners; EG did not prune it. Harmless (`https` parent `Accepted=True`), but status-based checks must select the parent by `sectionName`.
5. **Envoy `x-request-id` ≠ app `requestId`.** Envoy generates/forwards `x-request-id`; the app always generates its own (`genReqId` in `src/app.ts`) → the Envoy access log and the app log cannot be joined by request id (only by time + upstream pod). Open item, no code change (trusting an incoming id needs validation and a decision on client-supplied ids).
6. `kubectl apply -k deploy/k8s/gateway` reported `http-to-https configured` although the file had not changed since P10.3; `kubectl diff` right after → exit 0 (no persistent diff). Cause not known.

Open (P10.5):
- **Closed 2026-12-08 by P10.6 c** (`deploy/k8s/gateway/drills/p10-6-c-retry-get.sh`; results in P10.6 below: canary error budget observed, rollback < 0.1 s; `/readyz` passed at 1 ms, list was NOT served from Redis, canary error rate 55 %). Original note — **step d deferred by the owner** (manual multi-terminal flow): bad canary (`PG_STATEMENT_TIMEOUT_MS=1` on the canary only) at 10 % under k6, overall error ≈ 0.1 × canary error, rollback to 0 and the time from the patch to the last canary request (streamed Envoy access log, `upstream_host` = canary pod IP). To resume as one script (`deploy/k8s/canary/drill.sh`) + `k6:rollout`. Hypotheses: by-id → 5xx, list partly served from Redis (→ canary error ≈ 50 %, overall ≈ 5 % while weighted), `/readyz` may fail at 1 ms → new canary pod never Ready, rollout stalls with the old pod serving. Phase verification item "canary error budget observed" stays open until then.
- Not verified: EG weight encoding in Envoy; whether the header can be stripped for external clients (`LAB:` any client can force the canary); `kubeconform` on the canary overlay (not in `k8s:validate`).

## P10.6 Edge timeouts, retries, rate limit (plan approved 2026-12-08; steps a–e run by the owner 2026-12-08)

_2026-12-13: rule/5 `metrics-deny` (`Exact /v1/metrics` → Envoy `directResponse` 404, `metrics-deny-filter.yaml`, no backend) appended; weighted rules stay 0/2/3/4 — `docs/progress/auth.md` → Open items._

Files: `deploy/k8s/gateway/http-route.yaml` (rules `default` / `canary-header` / `reads` / `slow` with `timeouts.request`, `299b3dd`), `deploy/k8s/gateway/backend-traffic-policy.yaml` (BackendTrafficPolicies `movies-api-reads`: retries + local rate limit; `movies-api-default`: local rate limit; `05778af`, `0d3f6ff`, `470874a`), one-command drills `deploy/k8s/gateway/drills/p10-6-*.sh` (facts, b-timeouts, c-retry-get, inspect, d-retry-patch, e-ratelimit). Step-by-step numbers: `docs/learning/current-phase.md` → P10.6.

Rules (Gateway API precedence: exact path > longest prefix > method > most headers — not rule order; EG names clusters `rule/<index>`, rule names don't change that):

| rule | matches | timeout | retries | edge rate limit |
| --- | --- | --- | --- | --- |
| `default` (rule/0) | everything else, incl. all writes | 10 s | **never** | 1000 req/s |
| `canary-header` (rule/1) | `x-canary: always`, mirroring the matches below; since 2026-12-14 + `x-canary-key` (401 without) | 160 s | no | none until 2026-12-14 (bypass); now 10 req/s **per match** (7 → 70) — see "x-canary restriction" |
| `reads` (rule/2) | GET `/v1/movies*`, `/v1/review-jobs*` | 10 s | 2 × on connect-failure / reset / 500 / 502 / 503, 3 s per try, backoff 25–250 ms, other host | 1000 req/s **per match** |
| `slow` (rule/3) | POST `/v1/rag/answer`, `/v1/agent/ask`, `/v1/agent/ask/stream` (SSE, added 2026-12-13, not applied yet) | 160 s | no (billable / GPU) | none (app limiter) |
| `events` (rule/4, 2026-12-13, applied under `k6:rollout`: 0 failed of 18001) | GET `/v1/review-events/*` (live review text, SSE; app closes at 150 s) | 160 s | no (a retry only restarts the stream) | none (app: 50 streams/process) |

### Edge vs app responsibility (phase outcome)

| Concern | Edge (Envoy Gateway) | App | Why this split |
| --- | --- | --- | --- |
| Request timeout | backstop only: 10 s / 160 s per rule, > every app deadline | owns the budget: PG `statement_timeout` 2 s, RAG search 5 s / answer 30 s, agent 150 s → typed errors + metrics | The app knows what was cancelled and can clean up; an edge 504 is opaque (`upstream request timeout`) and the app only sees a disconnect (499). Without a value Envoy cuts at **15 s** — the agent was broken through the edge from P10.2 to P10.6 b unnoticed |
| Retries | only idempotent reads, bounded (2 retries, per-try timeout, backoff), to another pod | writes must be idempotent by design (not done: no `Idempotency-Key`); `If-Match` limits duplicates to one | P10.6 d: one retried PATCH = **3 committed writes** + 3 outbox events while the client got 504; the app does not cancel a transaction when the caller leaves |
| Rate limit | coarse global cap per Envoy replica (token bucket, no identity — client IP lost behind kind NodePort), 429 `text/plain`, no `Retry-After` | per-client and billable limits (Redis, per-IP + global across replicas), JSON 429 + `Retry-After` | the edge cannot tell clients apart here; the app can and must protect Gemini/Ollama spend |
| Canary analysis | split by weight (locality per backendRef, exact 10.05 %); edge 5xx counters | per-`track` app metrics are the source of truth | edge retries hide a bad canary: client 5xx 315 → 2 with 524 retries; `upstream_rq_5xx` does not count retried attempts |

### Verification (owner, 2026-12-08)

- a: Envoy routes had no `timeout`/`retry_policy`; `POST /v1/agent/ask` via Envoy → **504 after 15.05 s**, app aborted at 14.99 s (499).
- b: route split under k6 → 1 × 5xx at the apply (new clusters `rule/2`, `rule/3`; code not captured — hypothesis 503 NC); **agent 200 after 39.4 s** through Envoy (under k6 the app's own 503 after 108 s — CPU contention hypothesis).
- c: bad canary (`PG_STATEMENT_TIMEOUT_MS=1`, weight 10, k6 100 req/s): split 1809 / 30013 = 10.05 % of the weighted window, canary error rate 55 %; phase A client 5xx 3.5–6.0 %, phase B (retries) **2 client 5xx, 524 retries, +5.8 % backend load**, p99 13 → 38.6 ms; rollback < 0.1 s, 1 canary request after the patch. First run: policy `Accepted` but 0 retries — `retriable-status-codes` trigger missing (Envoy ignores the code list without it).
- d: row lock 1.5 s + lab retry policy (per-try 200 ms) on `default`: control 200 / +1 version; no `If-Match` → **504, version +3, outbox +3**; `If-Match` → 504, version +1 (two hidden 412s). App log: every abandoned attempt `request aborted` although each committed.
- e: `reads` lowered to 300 req/s, k6 400 req/s: api **300/s**, 429 at 96/s (`RL`), burst = `max_tokens` (first 429 at 2.98 s), buckets per match (other match of the rule unaffected).

Findings (P10.6, beyond the table): a policy can be `Accepted` and do nothing (verify with `config_dump` + counters); a route change that adds clusters is not hitless (1 × 5xx); Envoy 429 and app 429 are two different client contracts; `x-canary` bypasses the edge rate limit.

Open (P10.6): app-level idempotency for writes (`Idempotency-Key`) — implemented in P10.7 (below; drill open); edge access log not captured in b (5xx code at apply); per-match bucket semantics vs one bucket per rule (EG has no shared-bucket option checked); `x-canary` should be stripped/restricted for external clients; retry budget / circuit breaker not tuned; agent 503 under k6 not investigated; k6 `rollout.ts` counts 429 as "other" failures (no separate counter).

## `x-canary` restriction (P10 open item 2, option A; applied and verified by the owner 2026-12-14)

Before: `x-canary: always` was client-settable — anyone could pin itself to the canary and bypass the edge rate limit (no policy on `canary-header`). Decisions (owner): option A (2026-12-13), rate limit 10 req/s per match and strip the key before the upstream (2026-12-14).

- **Auth:** `deploy/k8s/gateway/canary-security-policy.yaml` — EG `SecurityPolicy` `movies-api-canary-key`, `apiKeyAuth` on HTTPRoute `movies-api` `sectionName: canary-header` only; key header `x-canary-key`; `sanitize: true` (Envoy removes the header before the upstream); keys in Secret `movies/canary-access-keys` (key = client id `drills`, value = the key; created by the owner, never in git, must exist before `apply -k deploy/k8s/gateway`). Fields checked against the pinned EG v1.9.4 `install.yaml` (sha256 matched): `apiKeyAuth.{credentialRefs, extractFrom[].headers, sanitize, forwardClientIDHeader}`, `targetRefs[].sectionName` = rule name. Why not strip `x-canary` (option C): rule matching happens before filters. Why not drop the rule (B): smoke via `port-forward` bypasses the edge being tested.
- **Rate limit:** `BackendTrafficPolicy` `movies-api-canary` (local, 10 req/s, no retries) in `backend-traffic-policy.yaml`; 7 matches → effective 70 req/s (per-match buckets, P10.6 e).
- **App:** `x-canary-key` added to the logger redact list (`LOG_REDACT`, `src/infrastructure/logger.ts`) as a second line; unit test covers all redacted headers. Finding: the suspected inert `req.headers.x-api-key` dot path **works** (fast-redact parses the hyphen; pino 10.4.0, probe + test) — no change.
- **Drills:** `scripts/lib/canary-key.sh` (key from `$CANARY_KEY` → 0600 file → `curl -H @file`, not in argv); `p10-6-b`, `p10-6-c` send it and fail fast without it; new `drills/p10-x-canary-key.sh` (401 without/wrong key, 200 + `rule/1` +5 with it, plain requests unaffected, burst → 429, do 401s consume tokens, `config_dump` per-route filters, key absent from canary logs; `FAIL_CLOSED=1` deletes + recreates the Secret).
- `LAB:` one static shared key, manual rotation, no audit, still on the public listener. Production: internal listener / VPN, or JWT/mTLS with short-lived credentials.
- **Verified (assistant, 2026-12-14):** `kubectl kustomize deploy/k8s/gateway` renders; the 4 EG policies validate with `kubeconform -strict` against JSON schemas generated from the pinned CRDs (a misspelled field is rejected — negative check); `bash -n` on the scripts; `npx tsc -p .`; `logger.test.ts` 10/10. `npm run k8s:validate` cannot fetch schemas in the sandbox (TLS). CEL rules and the controller's behaviour are not checked by this — `apply --dry-run=server` and the drill are.
- **Verified live (owner, 2026-12-14, kind):**
  - Apply under `k6:rollout` (`drills/p10-6-b-timeouts.sh`): server dry-run clean (CEL + schema); **0 failed of 18000**, 0 × 5xx (the change adds filters to existing routes, no new cluster); agent via Envoy 200 in 19.8 s; header requests with the key 200 ×5, `rule/1` +5 (`…06-58-16-174Z-rollout-p10-6-b.json`).
  - Matrix (`drills/p10-x-canary-key.sh`, two runs): no key / wrong key → **401** (body `Client authentication failed.`, `rule/1` +0); right key → 200, `rule/1` +5; no `x-canary` → 200 stable, `rule/1` +0; burst of 30 → **14 × 200 / 16 × 429** (10 tokens + refill during the ~1.5 s burst, isolated 200s among 429s = refill).
  - **401s do not consume rate-limit tokens:** 20 × 401, then the right key → 200 — api-key auth runs before the local rate limit, so key guessing cannot drain the bucket of a key holder.
  - `config_dump`: `api_key_auth` on exactly the 7 routes `rule/1/match/0…6`, nowhere else; `local_ratelimit` on rule/0, 1, 2 (as configured; slow/events/metrics-deny none).
  - Canary logs: key value 0, header name `x-canary-key` 0 — the canary runs image `p9.5` (no `LOG_REDACT` entry), so this is evidence for `sanitize` **only if** request headers are logged there (pino-http default serializer; owner check `grep -c '"x-canary":"always"' …/canary.log` > 0 not reported yet).
  - **Fail closed** (`FAIL_CLOSED=1`): Secret deleted → +1 s still 200 (old config), **+2 s 500** for the right key; SecurityPolicy `Accepted=False/Invalid: APIKeyAuth: secret movies/canary-access-keys does not exist`; requests without `x-canary` 200 meanwhile; Secret recreated → 200 within 1 s. Revocation by deleting the Secret takes ≈ 1–2 s to reach Envoy (one sample).
- Findings: EG answers an invalid SecurityPolicy with **500** for the targeted rule (not 401/503) — an alert on edge 5xx would fire on a missing Secret; Envoy's 401 has **no `WWW-Authenticate`** header (RFC 9110 requires one; Envoy behaviour, `LAB:` accepted); a route policy can be checked per route in `config_dump` (`typed_per_filter_config`).
- **Open:** owner: `grep -c` above, `npm test` (route tests) after the logger change. `drills/p10-6-c-retry-get.sh` precondition expected exactly 4 rule names (stale since `events`/`metrics-deny`); fixed 2026-12-14: prefix check of the 5 names whose indices the script uses.

## P10.7 App-level write idempotency (closed with open items 2026-12-13; f UI key + g drill open)

Plan, decisions and checklist: `docs/learning/current-phase.md`. Code: `src/modules/idempotency/`, migration `1797148785506_idempotency_keys.sql`.

- **Mechanism (key-first):** `Idempotency-Key` (optional, 1–255 printable ASCII) is claimed by the first statement of the write transaction — `INSERT ... ON CONFLICT (user_id, key) DO UPDATE ... WHERE expires_at <= now()` — then the movie write, then the 2xx outcome is stored (status, body, `ETag`/`Location`) before COMMIT. Replay: `Idempotent-Replayed: true`. Same key + other request hash → 422 `IDEMPOTENCY_KEY_REUSED`. 404/412 release the key (nothing was written). Routes: movie POST/PATCH/DELETE.
- **Why PG, not Redis:** key and write commit atomically; with Redis a crash between COMMIT and SET = duplicate. **Why no committed `pending` state:** all side effects (row, version, cache-invalidation outbox) are in the same transaction; a duplicate simply waits on the PK.
- **Proven (integration, owner 2026-12-13):** a duplicate arriving during the original waits and then replays; a wait longer than `lock_timeout` (500 ms) fails with `55P03` → 503 `RESOURCE_LOCKED` (the unique-conflict wait IS bounded by `lock_timeout`); original rollback → duplicate executes; keys are per user; expired keys are taken over; retried PATCH = version +1, one outbox row.
- **Clients:** the UI sends a key on the status PATCH and retries uncertain outcomes with it (P10.7 f, 2026-12-13, `docs/progress/ui.md` → Edit); k6 scenarios and drill scripts send none.
- **Failure modes / limits:** request without a key behaves as before (duplicates possible); replay is equal as JSON, not byte-equal (`jsonb` reorders object keys); a committed row without `status_code` is prevented by the app, not the DB (LAB); Envoy retries on `default` stay off — an edge retry racing the in-flight original would get 503 (app doesn't cancel on disconnect).
- **Metric:** `idempotency_requests_total{route,outcome=executed|replayed|not_stored|key_reused}`; in-flight timeouts appear as 503 in `http_requests_total`.
- **Retention (step d):** `src/workers/idempotency-cleanup.ts`, run by the worker's retention loop (`outbox-retention-runner.ts`, every 10 min, after outbox retention and session cleanup): batches of 1000 `expires_at < now()` (index `idempotency_keys_expires_at_idx`), `ORDER BY expires_at`, `FOR UPDATE SKIP LOCKED`, 30 s budget per run. Storage hygiene only — an expired key is already ignored (taken over by the next request). Races with a takeover: a locked row (claim in flight) is skipped; a takeover committed after the DELETE's snapshot is dropped by the `FOR UPDATE` re-check (new `expires_at`); a DELETE that locks first makes the request's INSERT wait, then insert fresh. Metrics `idempotency_keys_cleanup_deleted_total`, `idempotency_keys_cleanup_runs_total{outcome}` (pre-created at 0). Table size ≈ keyed writes per 24 h + ≤ 10 min. Integration tests: expired-only in batches, locked row skipped, in-flight takeover never deleted (`idempotency-cleanup.int.test.ts`, passed, owner 2026-12-13).

## P13.8 UI behind Envoy (written 2026-12-12, not applied)

Changes to this platform for the Angular UI — details, decisions and verification in `docs/progress/ui.md` → "Serving in kind": second image `movies-web` (nginx, `web/Dockerfile`; `kind load docker-image movies-web --name movies`), `deploy/k8s/app/web.yaml` (rolled out by `deploy.sh`), NetworkPolicy `web-ingress` (Envoy → :8080 only), own HTTPRoute `movies-web` (PathPrefix `/`), and **`movies-api` rule `default` narrowed to PathPrefix `/v1` + Exact `/healthz`, `/readyz`** (rule indices and Envoy cluster names `rule/0…3` unchanged). Apply the gateway kustomization under `npm run k6:rollout` (P10 open item: 5xx at a cluster-adding route apply).
