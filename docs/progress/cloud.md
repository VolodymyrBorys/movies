# P11 — Infrastructure as Code and CD without a cloud

_Technical source of truth for P11 (plan and decisions: `docs/learning/current-phase.md`). Scope by owner decision (2026-12-08): no AWS account, no cost — OpenTofu, S3-compatible state in local MinIO, Moto as the AWS API emulator, the kind cluster from P9/P10, GitHub Actions._

Every `tofu apply`, `kubectl` and docker command here is run by the owner.

## 1. The model: config, state, reality

```
 config (*.tf)          state (terraform.tfstate)          reality
 "what I WANT"          "what Tofu KNOWS it manages"       (kind cluster, MinIO, Moto)
      │                         │                                │
      └──────────┐   ┌──────────┘                                │
                 ▼   ▼                                           │
              tofu plan  ── refresh: reads real objects ◀────────┘
                 │          by the IDs stored in state
                 ▼
         diff = config vs (state refreshed from reality)
                 │
              tofu apply ── calls the APIs (create / update / delete)
                 │
                 ▼
         new state written to the backend (MinIO)
```

- **Config** is declarative: the desired end state, not the steps.
- **State** is Tofu's memory: for every address (`aws_s3_bucket.state`) the real object's ID and attributes. Without it Tofu does not know it owns anything (restore drill, §4).
- **Plan** = refresh + diff. **Apply** executes the diff and writes the new state.
- **Drift** = reality changed outside Tofu (e.g. `kubectl edit`); the next `plan` shows it.
- **Providers** are plugins (separate binaries, gRPC) that translate resources into API calls: `hashicorp/aws` (S3 API → MinIO; later AWS API → Moto), `hashicorp/kubernetes` (Kubernetes API), `hashicorp/http`. `tofu init` installs them; `.terraform.lock.hcl` pins versions + hashes (like `package-lock.json`) and is committed.
- **OpenTofu vs Terraform**: OpenTofu is the MPL-licensed fork (Linux Foundation) made after Terraform moved to BSL in 2023. Same HCL, same state format, same providers (own registry, `registry.opentofu.org`). Used here: `for_each` in `import` blocks (OpenTofu ≥ 1.7).

### The reviewed-plan flow

```
tofu plan -out=X.tfplan   →   review (tofu show X.tfplan)   →   tofu apply X.tfplan
```

`apply` without a plan file re-plans and may act on a reality that changed since the review. `apply X.tfplan` executes exactly the reviewed actions and refuses if the state changed in between (stale plan). This is the flow CI/CD uses in P11.6 (plan artifact + manual approval). Plan files are gitignored (`*.tfplan`): they contain state values.

## 2. Layout

| Path | Role | State |
| --- | --- | --- |
| `infra/local/compose.yml` | MinIO (Chainguard image) + Moto 5.2.7, both pinned by digest, ports on 127.0.0.1 (MinIO 9000/9001, Moto 5050) | MinIO: named volume `minio-data`; Moto: in memory |
| `infra/local/env.example`, `.env` | MinIO root credentials (`.env` gitignored, generated with `openssl rand`) | — |
| `infra/local/tofu-env.sh` | `. infra/local/tofu-env.sh` from the repo root: exports them as `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | — |
| `infra/bootstrap/` | creates the state bucket `movies-tofu-state` + versioning | **local** file (gitignored) |
| `infra/envs/kind/` | the kind cluster's platform (P11.2) + External Secrets Operator (P11.4) | MinIO `envs/kind/terraform.tfstate` |
| `infra/modules/platform/`, `infra/modules/external-secrets/` | modules called by `envs/kind` (P11.3, P11.4) | — |
| `infra/envs/aws-emulated/` | AWS-shaped resources in Moto: secret + IAM (P11.4) | MinIO `envs/aws-emulated/terraform.tfstate` |
| `deploy/k8s/external-secrets-demo/` | SecretStore + ExternalSecret (kubectl, not Tofu) | — |

## 3. Remote state (P11.0–P11.1)

**Why remote.** Local state works for one person. A team and CI need: one shared copy, a lock (two concurrent applies corrupt the state), history (roll back a bad write).

**Why MinIO works.** The S3 backend and the AWS provider are S3 API clients. MinIO implements the S3 API, so pointing `endpoints.s3` at `http://127.0.0.1:9000` is enough, plus: `use_path_style` (`host/bucket/key`), and skipping the AWS-only calls (`skip_credentials_validation`, `skip_requesting_account_id`, `skip_metadata_api_check`, `skip_region_validation`). Backend blocks cannot use variables — the endpoint is a literal.

**Bootstrap (chicken-and-egg).** The bucket that stores state must exist before any remote state. `infra/bootstrap` creates only that bucket and keeps its own state locally. Losing that file loses no data, only Tofu's knowledge of the bucket (`tofu import aws_s3_bucket.state movies-tofu-state` recovers it). `prevent_destroy` on the bucket: destroying it destroys every environment's state.

**Locking (`use_lockfile`, OpenTofu ≥ 1.10).** Before writing state, Tofu creates `<key>.tflock` with a conditional write `If-None-Match: *` ("only if it does not exist"). The store checks atomically; a second writer gets **412 PreconditionFailed** → `Error acquiring the state lock` with Lock Info (who, operation, when). The lock is released by deleting the object. A store that ignored the header would let both writers "hold" the lock — which is why the drill below is the proof for the chosen store. (Before 1.10 the lock lived in a DynamoDB table.)

**Versioning.** Every state write is a new object version; deleting adds a delete marker and keeps the data.

### Evidence (owner, 2026-12-08)

- MinIO `RELEASE.2026-12-07T00-10-36Z` (Chainguard builds from source; upstream stopped publishing community images in 2025-10), Moto 5.2.7, OpenTofu 1.13.11, aws provider 6.75.0.
- Bootstrap: 2 added; re-`plan` = no changes (MinIO answers every bucket attribute the provider reads — no phantom drift).
- **Lock drill:** terminal A `apply -var drill_marker=v2` waiting at its prompt (holds the lock); terminal B `plan -lock-timeout=0s` → `PutObject` of the `.tflock` → 412, Lock Info `OperationTypeApply`; A answered `no` → lock released → B's `plan` passed. The `.tflock` version history shows each lock as PUT + DEL marker; the rejected attempt left no version.
- **Restore drill:** state v2 → `mc rm` (delete marker) → `mc cp --version-id <last PUT>` onto the same key → `plan` = no changes, same resource id. Not shown: the `plan` while the state was missing (expected `1 to add` — applying it would create a duplicate: **a plan that suddenly wants to create things that should exist means check the state first**).
- `mc`: Chainguard `minio-client` pinned by digest, run as `docker run --rm --network movies-infra-local_default -e MC_HOST_local …` (credentials passed by variable name, not on the command line).

### Runbook: restore a state version

```bash
. infra/local/tofu-env.sh
export MC_IMAGE="cgr.dev/chainguard/minio-client@sha256:56fc06cf128a1398407497cadae256989dd244e2d15865cf81fc3c7aa06e3356"
export MC_HOST_local="http://${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}@minio:9000"
mc() { docker run --rm --network movies-infra-local_default -e MC_HOST_local "$MC_IMAGE" "$@"; }

mc ls --versions local/movies-tofu-state/envs/kind/          # pick the PUT version of terraform.tfstate
mc cp --version-id <VERSION_ID> \
  local/movies-tofu-state/envs/kind/terraform.tfstate \
  local/movies-tofu-state/envs/kind/terraform.tfstate
tofu -chdir=infra/envs/kind plan                             # verify before anything else
```

Restoring state does not change reality: after a restore, `plan` shows the difference between the restored memory and what actually exists.

## 4. Platform under Tofu via import (P11.2)

**Starting point.** `deploy/k8s/platform/install.sh` installed Envoy Gateway v1.9.4 and cert-manager v1.21.3 from pinned release manifests (sha256) with `kubectl apply --server-side --field-manager=movies-platform-install`. No Helm release exists, so `helm_release` cannot be imported (decision: option A, `kubernetes_manifest` per object).

**What `import` does.** It writes "this address = that existing object" into state. It changes nothing in the cluster. After it, Tofu owns the objects: drift shows in `plan`, upgrades go through `apply`, deletes are guarded. The proof that the config describes what runs is a plan with **`0 to add, 0 to change`**: `add` > 0 means an import ID did not match (Tofu would create a second object); `change` > 0 is a diff to understand before applying.

**How `infra/envs/kind/platform.tf` works.**

1. `data "http"` downloads both manifests during `plan`; postconditions require HTTP 200 and `sha256(body)` = the pin (same bytes as `install.sh`; verified offline: the function hashes the body identically).
2. Each file is split on `---` lines; comment-only documents are skipped by a regex, not `try()` (a real parse error must fail, not drop an object).
3. One `kubernetes_manifest` instance per object, key `<component>/<kind>/<namespace|_>/<name>`: 87 objects (41 + 47 − the certgen Job), keys unique (checked offline).
4. Two resources: `foundation` (2 Namespaces + 27 CRDs, `prevent_destroy` — deleting a CRD deletes every Gateway/HTTPRoute/Certificate) and `workload` (58 objects, `depends_on` foundation for a fresh install).
5. `import` blocks with `for_each` over the same keys; ID format `apiVersion=…,kind=…[,namespace=…],name=…`.
6. `creationTimestamp: null` (one Envoy Gateway ClusterRole) is removed from the manifest: server-owned field.

**Server-side apply and field managers.** The API server records which manager owns each field (`managedFields`). Tofu applies as `movies-platform-install` — the same manager as `install.sh` — so the takeover has no conflicts (`force_conflicts = false`: a conflict means someone else owns a field, and we want to see it). Fields owned by others stay theirs: the webhooks' `caBundle` is written by cert-manager's cainjector / Envoy Gateway's certgen and is absent from the manifests (checked), so Tofu never overwrites a CA.

**Not managed (`LAB:`).** Job `eg-gateway-helm-certgen`: one-shot, `ttlSecondsAfterFinished: 30`, already gone — nothing to import, and re-running it on every apply is unwanted; a fresh cluster still needs `install.sh` once. State size: every CRD schema is stored (several MB). `plan` needs the cluster (kubeconfig, context `kind-movies`) — CI plans only the emulated-AWS root (P11.5).

### Steps

```bash
. infra/local/tofu-env.sh
tofu -chdir=infra/envs/kind init
tofu -chdir=infra/envs/kind validate
tofu -chdir=infra/envs/kind plan -out=p11-2.tfplan
tofu -chdir=infra/envs/kind show p11-2.tfplan | grep -E '^Plan:|will be (created|updated in-place|destroyed)|must be replaced'
# expected: Plan: 87 to import, 0 to add, 0 to change, 1 to destroy   (the destroy = terraform_data.drill)
tofu -chdir=infra/envs/kind apply p11-2.tfplan
```

### Reading the first import plan (owner run, 2026-12-08)

`Plan: 87 to import, 0 to add, 87 to change, 1 to destroy` — "87 to change" is expected for `kubernetes_manifest` and is **not** by itself a change to the cluster. The diff body (195k lines, reviewed by script) showed:

| Diff | Count | Meaning |
| --- | --- | --- |
| `+ manifest = {…}` | 87 | import stores only the live `object`; the first apply writes our YAML into state |
| `labels` / `annotations` `-> (known after apply)` | 64 / 37 | default `computed_fields` of the provider; same values |
| Deployment `envoy-gateway`: `memory "1Gi" -> "1024Mi"` | 1 | **phantom diff**: upstream YAML says `1024Mi`, the API server stores the canonical `1Gi` |
| Deployment `envoy-gateway`: `imagePullSecrets null -> []` | 1 | **phantom diff**: the server drops an empty list |

Not applied: a phantom diff appears on every plan, and `kubernetes_manifest` typically fails such an apply with "Provider produced inconsistent result" (planned `1024Mi`, server returns `1Gi`). Fix: `local.eg_deployment_rules` rewrites the two literal JSON fragments of that one object (`1024Mi` → `1Gi`, `"imagePullSecrets":[],` removed); a precondition requires each fragment to occur exactly once, so an upgrade that changes the YAML fails instead of silently losing the fix. Checked offline: both fragments found once, result `limits.memory = "1Gi"`, no `imagePullSecrets`, the other 86 objects byte-identical.

**How to review a `kubernetes_manifest` import plan:** ignore `+ manifest` and labels/annotations `-> (known after apply)`; every other `->` inside `object` is either a real change or a server normalization, and each one must be explained before `apply`.

### Evidence (owner, 2026-12-08)

- Second plan: same summary; scripted scan of the 21 MB plan text (skipping 5,027 CRD description heredocs) found **no leaf value change inside `object`** outside labels/annotations; the 2 Namespaces had no `object` diff at all.
- `apply p11-2.tfplan` → `87 imported, 0 added, 87 changed, 1 destroyed` (the destroy = `terraform_data.drill`).
- Deployment `generation` in `envoy-gateway-system` and `cert-manager` identical before and after → no spec change, no rollout.
- Re-`plan` → **No changes**: config, state and cluster agree.
- `managedFields` of `envoy-gateway`: `movies-platform-install Apply` + `kube-controller-manager Update` (status) — no new manager: the takeover by the same field manager is invisible to the API server.

### Drift drill (owner, 2026-12-08)

1. `kubectl -n envoy-gateway-system scale deploy/envoy-gateway --replicas=2` → `managedFields` gained `kubectl Update scale`: an Update through the `scale` subresource **takes ownership** of `.spec.replicas` away from the applier.
2. `plan` → `1 to change`, only `replicas = 2 -> 1` (the other 86 objects unchanged): drift is visible regardless of who made it.
3. `apply` → **conflict** `Apply failed with 1 conflict: conflict with "kubectl" with subresource "scale" using apps/v1: .spec.replicas`. With `force_conflicts = false` Tofu does not overwrite a field another manager owns with a different value — the hypothesis before the drill, confirmed.

4. Resolution (owner decision: option a, no config change): `kubectl … scale --replicas=1` → `plan` = No changes. `managedFields` keep `kubectl Update scale`: no apply ran, so Tofu did not regain co-ownership of `.spec.replicas`. Harmless today; if a future manifest changes `replicas`, that apply conflicts again.

Rejected: option b (temporary `force_conflicts = true`). It applies to all 58 `workload` objects; forgetting to revert it would make Tofu silently take fields from legitimate owners (HPA → `replicas`, cainjector → `caBundle`) — an outage risk larger than the drift.

**Runbook — `apply` fails with a field manager conflict:** read the conflicting manager and field in the error; decide who should own the field. If the config is right, make the value equal by hand (`kubectl scale` / `kubectl patch`) so the values no longer differ, then `plan`. Never flip `force_conflicts` globally to get past one conflict.

Lesson: in Kubernetes, drift detection (plan) and drift correction (apply) are different problems. Plan compares values; apply is subject to SSA ownership. An IaC tool that silently forced every field would also fight legitimate owners (an HPA owns `replicas`, cainjector owns `caBundle`).

## 5. Module and `moved` (P11.3)

**Layout.** `infra/modules/platform/` (`main.tf` = the former `envs/kind/platform.tf` via `git mv`, `versions.tf`, `outputs.tf`); `infra/envs/kind/platform.tf` = `module "platform"` + `import` + `moved` blocks.

**Why a module with one environment.** Honest scope: there is one caller, so the module brings no reuse yet; this step practises the mechanics — module addresses (`module.platform.kubernetes_manifest.workload["…"]`), provider inheritance, `moved`, root-only `import` blocks. The value appears with a second environment.

**Module interface.** No input variables: versions, sha256 pins and normalizations are coupled (a new version may need new normalizations), so they change together inside the module. A module declares `required_providers` but does not configure providers: the root's `provider "kubernetes"` (kubeconfig, context) is inherited. Output `import_ids` feeds the root's `import` blocks (allowed only in a root module); they are no-ops for objects already in state and matter on a fresh cluster (`install.sh` → `tofu apply` adopts instead of failing on "already exists").

**`moved`.** A changed address without `moved` reads as "destroy old + create new". Here that would be 87 creates (failing: the objects exist) and 87 destroys — and `prevent_destroy` on the CRDs/Namespaces turns a missing or wrong `moved` into a failed plan instead of deleted CRDs. One block per resource moves all its `for_each` instances. `apply` of a moves-only plan rewrites addresses in state and makes no API call to the cluster. The blocks can be removed once every state that had the old addresses is applied (one state here; kept as documentation).

### Evidence (owner, 2026-12-08)

- `plan`: `0 to add, 0 to change, 0 to destroy`, 87 × `has moved to`, no create/update/destroy/import lines. `for_each` in `import` over a module output (data-dependent) works, as it did over root locals in P11.2.
- `apply`: `0 added, 0 changed, 0 destroyed`; re-`plan` = No changes (no `moved` lines: the addresses are in state); `state list` shows `module.platform.…`.

## 6. Secrets: Moto Secrets Manager → External Secrets Operator (P11.4)

**Flow.** `infra/envs/aws-emulated` (aws provider → Moto) creates secret `movies/eso-demo` (JSON `{"greeting": …}`), policy `movies-eso-read` (GetSecretValue/DescribeSecret on that ARN only) and role `movies-eso` (IRSA-style trust, placeholder OIDC). `infra/envs/kind` installs ESO v2.15.0 (`helm_release`, module `external-secrets`) with env `AWS_SECRETSMANAGER_ENDPOINT=http://host.docker.internal:5050`. `deploy/k8s/external-secrets-demo` (kubectl) adds SecretStore `moto` + ExternalSecret `eso-demo` (`refreshInterval: 30s`) → Kubernetes Secret `eso-demo` in `movies`.

**Why these choices.** Release manifest rejected: it targets namespace `default`, and the webhook TLS Secret would end up in Tofu state; the Helm chart is pinned by version only (`LAB:`). CRs are not in Tofu: `kubernetes_manifest` needs the CRD at plan time, so CRDs and CRs cannot be created in one apply. The real app secret `movies-secrets` stays out of ESO: Moto is in memory, a restart would leave the app without credentials. `LAB:` static fake keys in `moto-credentials`; on EKS the ESO service account would assume `movies-eso` via IRSA / Pod Identity, and IAM would actually be enforced.

```bash
. infra/local/tofu-env.sh
tofu -chdir=infra/envs/aws-emulated init && tofu -chdir=infra/envs/aws-emulated apply
tofu -chdir=infra/envs/kind init -upgrade && tofu -chdir=infra/envs/kind apply      # helm_release
kubectl --context kind-movies apply -k deploy/k8s/external-secrets-demo
kubectl -n movies get externalsecret eso-demo                                       # SecretSynced True
```

### Evidence (owner, 2026-12-08)

- `aws-emulated`: 5 added. ESO pods ready; SecretStore `Valid`. ExternalSecret first `SecretSyncedError` (created in the same second as its store: 2 × `could not get secret data from provider`), synced by the controller's retry with no intervention → `hello-from-moto-v1` (pod → `host.docker.internal:5050` → Moto works).
- **Value update via Tofu:** `plan -var demo_value=hello-from-moto-v2` → `aws_secretsmanager_secret_version` **must be replaced** (`-/+`, 1 add / 1 destroy): a version is immutable, a new value is a new version carrying `AWSCURRENT`. The Secret showed `v2` at the first poll; exact latency not measured (apply end time not captured), bounded by `refreshInterval` — ESO **polls**, it is not notified (on AWS each poll is a billed `GetSecretValue`). Not observed: an ESO poll landing between the destroy and the create (a moment with no `AWSCURRENT` → one failed sync, Secret unchanged) — hypothesis.

### Drill: the secret store loses its data (Moto restart)

1. `docker compose … restart moto` (in-memory → every resource gone). ExternalSecret → `SecretSyncedError`, `Ready False`; controller log `Secret does not exist`. Kubernetes Secret `eso-demo` **kept the last value** (`v2`): consumers keep running on the last known value.
2. `plan` → **5 to add**: refresh found nothing, so Tofu plans to re-create everything — the state is compared with reality, not trusted. The plan restores **`v1`**, not `v2`: `v2` existed only in a `-var` flag and in state; recovery rebuilds what is in **code**. A value that must survive a rebuild belongs in versioned code / `*.tfvars`, not on the command line.
3. `apply` (16:29:11) → 5 added; the secret got a **new ARN** (`…-pYuwhM` → `…-cZoBfQ`). The policy is correct only because Tofu regenerated it from the new ARN; anything outside Tofu pinned to the old ARN would break on AWS.
4. **Recovery was not immediate:** the Secret flipped to `v1` at 16:31:11 — **120 s** after the store was back. Controller log, retries of the failing ExternalSecret: intervals 1, 2, 4, 8, 16, 32, 64, 128 s — per-object exponential backoff (consistent with controller-runtime's default rate limiter; its cap, ~1000 s by default, not verified for ESO and not reached). `refreshInterval` applies only after a successful sync: the attempt after 16:29:11 was already scheduled 128 s after the previous failure (16:29:03). The next interval would have been 256 s. After the success: two reconciles in the same second (the second presumably triggered by the update of the owned Secret), then the normal 30 s refresh resumed.
5. `force-sync` annotation (`kubectl annotate externalsecret eso-demo force-sync=$(date +%s) --overwrite`) was run only after the sync had already happened → **not proven** to skip the backoff.

**Runbook — the secret store was down and is back:** check `kubectl get externalsecret -A` for `Ready False`; expect recovery after up to one backoff interval (minutes after a long outage), or trigger `force-sync` (unproven here). Alert on the ExternalSecret `Ready` condition / ESO sync-error metrics, not on the Secret's value — the Secret looks healthy while it is stale.

## 7. CI on GitHub Actions (P11.5)

**Workflow.** `.github/workflows/ci.yml`, triggers `pull_request`, `push` to `master`, `workflow_dispatch`. Independent jobs on `ubuntu-24.04`, nothing pushed or applied:

| Job | Checks |
| --- | --- |
| `node` | Node 26.13.1 (= Dockerfile base) → `npm ci`, `npx tsc -p .`, `npm test`, `npm run k6:typecheck` |
| `integration` (2026-12-14) | service containers `postgres:17.12-alpine`, `redis:8.10.3-alpine`, `rabbitmq:4.4.1-alpine` (digests; health-checked) → `npm ci`, `npm run test:integration` (globalSetup migrates the empty `movies_test`). Added after PR #24 merged a 500 on every movie PATCH (`42P08`) with CI green: unit tests mock PG. Throwaway credentials in the job `env:`; RabbitMQ user is not `guest` (loopback-only) and `RABBITMQ_DEFAULT_VHOST=movies_test` creates the vhost. **Not verified yet:** first GitHub run, duration, flakiness |
| `promtool` | `check rules` + `test rules` in `prom/prometheus:v3.4.0` (digest) |
| `k8s` | kubeconform v0.8.0 (sha256-verified download) + runner's kubectl → `npm run k8s:validate` |
| `image` | `docker build` of `movies:ci` + `movies-web:ci` (no push, D2 = a) + trivy 0.77.0 from its image (digest), one DB cache per job: per image a HIGH/CRITICAL **report** (`--exit-code 0`), then a **gate** (2026-12-13, owner): `--severity CRITICAL --ignore-unfixed --ignorefile .trivyignore --exit-code 1` on every PR/push (option A); the UI gate runs even if the API gate failed |
| `tofu` | `fmt -check -recursive infra`; `init -backend=false -lockfile=readonly` + `validate` for `bootstrap`, `envs/kind`, `envs/aws-emulated` |
| `tofu-plan-aws-emulated` | Moto service container (same digest as `infra/local/compose.yml`, `5050:5000`), local backend via a generated `ci_backend_override.tf`, `plan -out` (not uploaded) — moved to `infra.yml` in P11.6 (§8) |

**Supply chain.** Actions pinned by commit SHA with the tag in a comment (`checkout` v7.0.1, `setup-node` v7.2.0, `setup-opentofu` v2.0.2; resolved with `git ls-remote`, 2026-12-08); container images by digest; trivy runs from its own image instead of a third-party action; `permissions: contents: read`, `persist-credentials: false`; no secrets in any job. `-lockfile=readonly`: CI fails instead of rewriting `.terraform.lock.hcl`.

**Why a local backend for `plan` (option a, owner, 2026-12-08).** MinIO runs on the owner's `127.0.0.1` and is unreachable from a runner; MinIO in CI would hold an empty, throwaway state anyway, so it would prove nothing beyond what the P11.1 lock drill already proved. The `*_override.tf` backend block replaces the S3 backend for that run only. Trade-off: CI does not exercise the S3 backend or locking. `envs/kind` gets `validate` only (no cluster in CI; `validate` reads no data sources, so the `data "http"` downloads do not run). `LAB:` a green plan against Moto is not proof it works on AWS.

### Evidence (2026-12-08)

- Assistant, before commit: workflow YAML parses (6 jobs); local `promtool check rules` + `test rules` SUCCESS (local promtool 3.16.0, CI uses 3.4.0); `tofu fmt -check -recursive infra` exit 0.
- PR #17 (`p11-iac` → `master`, merged by the owner): run on `667fbba` **success**, all six jobs green (job list and durations via the public GitHub API: kubeconform 8 s, promtool 25 s, node 25 s, tofu validate 33 s, plan 33 s, image + trivy 44 s). The `push` run on `master` (`924990e`) was still running when checked.
- `plan` summary: `Plan: 5 to add, 0 to change, 0 to destroy.` — read by the owner in the `infra` run 48093549409 (`gh run view --log`, 2026-12-08), the plan job that moved there from `ci.yml`.
- **Not verified:** the deliberate red run (format error → `tofu` job fails); trivy findings in CI before the gate (report-only runs); **trivy gate (2026-12-13) not yet run on GitHub** — flags checked against local trivy 0.77.0 `--help` only, YAML parsed; `.trivyignore` is empty on purpose (no current scan available to the assistant: the sandbox cannot download the trivy DB). Expected first-run risk: a fixable CRITICAL (e.g. cross-spawn in `movies:ci`, 2026-12-04 scan) turns the job red → fix or a reasoned, expiring `.trivyignore` entry. Trade-off accepted: the daily DB can turn CI red without a code change.
- **Trivy gate, first GitHub run (2026-12-14, PR #23 run 49238496918): red as expected** — reports green, both gates failed. `movies:ci`: `cross-spawn` 7.0.6 CVE-2026-137199 (CRITICAL, Windows-only command injection; transitive via `@modelcontextprotocol/sdk` ^7.0.5 and `gaxios → rimraf → glob → foreground-child` ^7.0.6) → **fixed** by a lockfile-only `npm update cross-spawn` → 7.1.2 (`4ef1319`, owner-approved). `movies-web:ci` (alpine 3.24.2): nginx 1.30.6-r1, 4 CVEs fixed in 1.30.7-r0 (CVE-2026-113425 mail proxy, -121810 HTTP/3, -123007 and -123633 HTTP/2) → **accepted** in `.trivyignore` with `exp:2026-12-28` (`6d64f62`): our nginx only has `listen 8080;` (HTTP/1.1, no mail/http2/quic, TLS + HTTP/2 end at Envoy), and no `nginx-unprivileged:1.30.7-alpine-slim` image existed on Docker Hub (latest 1.30.6 = the pinned digest; mainline 1.31.7 not adopted: branch change, fix status unknown). PR #24: all six jobs green incl. both gates (public GitHub API). **Open:** bump the nginx digest when 1.30.7-alpine-slim appears and delete the four entries before 2026-12-28 (else the gate turns red again). Job logs need auth (403 via the public API): the owner pastes `gh run view <id> --log-failed`.
- **nginx exceptions removed (2026-12-14, owner-approved):** the base image itself was the problem — `nginxinc/nginx-unprivileged` had not been rebuilt since 2026-10-19 (1.30.6) while nginx shipped 1.30.7, 1.30.8 and 1.30.9 (2026-12-09, six more CVEs; nginx.org's Alpine repo had all three), and the official `nginx:1.30.9-alpine-slim` was published 2026-12-12 (Docker Hub API). `web/Dockerfile` now uses the official image by digest; non-root comes from our `nginx.conf` (port 8080, `/tmp` paths, no `user`) + `USER 101` (the image's `nginx` user), not from the base. The four `.trivyignore` lines are deleted. Lesson: a pinned digest freezes the upstream's maintenance too — check the publisher still releases (last push date vs. upstream releases) before accepting a CVE "until the image exists". **Not verified yet:** CI gate on the new image; kind pod logs (entrypoint scripts skipping `default.conf` on the read-only root fs) + CSP/headers unchanged.

## 8. CD: reviewed plan → approval → apply (P11.6)

**Why D3 = b was revised to B (owner, 2026-12-08).** D3 = b said "CI publishes the plan, the owner applies it locally". A saved plan is bound to the state it was made from: CI plans from an empty local state against CI's Moto, the owner's state lives in MinIO and already holds the resources, so the CI plan describes changes to a different infrastructure (exact `tofu apply` error for that case not observed). Re-planning locally would make "applied plan = reviewed artifact" meaningless. Exposing MinIO/Moto to GitHub (tunnel) rejected: public repo + state with secrets. **B:** the whole chain runs in CI against a throwaway Moto; the owner keeps applying the local environment by hand, as before. In production the CI runner reaches the real backend and the problem does not exist — it comes from the lab's `127.0.0.1` state.

**Workflow** `.github/workflows/infra.yml` (triggers: `infra/**`, the workflow, the encryption script):

- `pull_request`: job `plan` only (summary = `tofu show`); no secret, no upload (fork PRs get no secrets anyway).
- `push` to `master` / `workflow_dispatch`: `plan` (Moto service, local backend override, encrypted, `-out=tfplan`, sha256 → job output, `upload-artifact` retention 1 day) → `apply` (`environment: moto-ci`, waits for approval; fresh Moto; `download-artifact` verifies the upload digest; sha256 == plan job output; `apply tfplan` — no new plan; `plan -detailed-exitcode` must be 0). Job `apply` has its own `concurrency` group with `cancel-in-progress: false`.
- **Environment `moto-ci`** (owner, GitHub UI): required reviewer = owner, prevent self-review off (single reviewer), deployment branches = `master` only. Without it GitHub creates the Environment on first use with no protection → unapproved apply.

**Encryption.** The plan holds `secret_string` in clear text; artifacts of a public repository can be downloaded outside the workflow. OpenTofu's native encryption (not in Terraform): `TF_ENCRYPTION` = body of the `encryption` block (`pbkdf2` key provider + `aes_gcm`, `enforced = true` for `state` and `plan`), written to `$GITHUB_ENV` by `.github/scripts/tofu-encryption-env.sh` from the repository secret `TOFU_PLAN_PASSPHRASE` (`openssl rand -hex 32`; hex only, so it embeds in HCL without escaping). One script for both jobs: key provider/method names are stored in the encrypted file's metadata — renaming them without a `fallback` block makes old files unreadable. Repository secret, not Environment secret: job `plan` has no `environment`. `LAB:` static passphrase; production = KMS key provider with rotation, and the same encryption for remote state.

### Evidence (2026-12-08)

- PR #18 (`p11-cd`): `ci` all green; `infra` job `plan` success, `apply` **skipped** (by design on PRs).
- Environment `moto-ci` read via the public API: `required_reviewers` = owner, `prevent_self_review: false`; `custom_branch_policies: true`, policy `master` (branch).
- Run 48093549409 on `master` (`c51e02d`, merge of PR #18), job/step results via the public API: `plan` 15:26:23→15:27:01 — `encryption config` success (secret present and well-formed), artifact `tfplan-aws-emulated` 11 550 B, digest `sha256:ad4d18a1…`, 1-day expiry; **≈4.5 min waiting for approval**; `apply` 15:31:32→15:32:12 — download (digest verified), `verify plan file = reviewed plan` success (the step fails on any sha256 mismatch), `apply tfplan` success, `re-plan must be empty` success (exit 2 would have failed it).
- Owner, `gh run view 48093549409 --log` (session 26): `Plan: 5 to add, 0 to change, 0 to destroy.` (15:26:54) → `Apply complete! Resources: 5 added, 0 changed, 0 destroyed.` (15:32:00) → re-plan `No changes.` (15:32:06).
- **Artifact is encrypted** (owner, `gh run download 48093549409 -n tfplan-aws-emulated`, session 26): file 15 140 B (API size 11 550 B = stored compressed); first bytes `{"me` — not a zip (`PK`), `unzip -l` fails ("End-of-central-directory signature not found"); `grep -c hello-from-moto` = 0; top-level JSON keys `encrypted_data`, `encryption_version`, `meta`; `meta` values are base64 JSON starting `{"salt"` (pbkdf2 parameters — public by design, useless without the passphrase). The job log prints `TF_ENCRYPTION` under `env:` with the passphrase masked as `***`.
- **Stale-plan drill — confirms the hypothesis** (owner, session 26): `gh run rerun --job <apply>` of run 48093549409 → approval → attempt 2 `success` 16:40:53: `Apply complete! Resources: 5 added` (16:40:42) of the plan made at 15:26 (≈75 min old), re-plan `No changes`. A saved plan is refused as stale only when the state changed after planning; here every `apply` starts from an empty local state on a fresh Moto, so an old plan applies again. Protection against an outdated reviewed plan therefore rests on the 1-day artifact retention + manual approval, not on Tofu. With a shared remote state (production, or the owner's MinIO) the same re-run would fail as stale — not demonstrated (would need a local drill).
- **Not verified:** who approved (timing only); the offline encryption test (declined); reject drill (Reject → `apply` does not run); whether a newer run's pending `apply` supersedes an older one waiting for approval.

## 9. What emulation does not cover

IAM is not enforced by Moto (least privilege only described); no VPC/NAT/security-group networking; no EKS (kind: no node groups, IRSA/Pod Identity, VPC CNI); no RDS/ElastiCache/Amazon MQ; no OIDC → AWS. A green `plan` against MinIO/Moto is not proof it works on AWS.

## 10. kind ↔ EKS mapping (P11.7, paper only)

No AWS account (owner): nothing below was deployed. It records what each lab piece stands in for and what would change on EKS.

| Concern | Lab (kind, Docker Desktop) | EKS equivalent | What changes |
| --- | --- | --- | --- |
| Control plane | kind control-plane container | EKS managed control plane | billed per hour (§12); upgrades = EKS version policy (standard 14 months, then extended support at a higher rate) |
| Nodes | 2 kind workers, pinned `kindest/node` | managed node group (or Karpenter) in private subnets | nodes come and go → PDB + HPA (P9.5) matter for real; ARM (Graviton) needs a multi-arch image — CI builds amd64 only |
| Pod networking | kindnet; NetworkPolicy enforced by kind's CNI | VPC CNI (pod IP from the subnet) + NetworkPolicy via the VPC CNI network policy agent, plus security groups (node / pod) | egress allow-list `192.168.65.254/32` (P10.1) becomes the CIDRs / SGs of RDS, ElastiCache, MQ endpoints |
| Edge | Envoy Gateway, NodePort 30443 ← host `127.0.0.1:8443` | Envoy Gateway Service `type: LoadBalancer` → NLB (AWS Load Balancer Controller), public subnets | `envoyService.patch` NodePort pins go away; NLB is billed per hour + capacity units |
| TLS | cert-manager, local CA | cert-manager + ACME (Let's Encrypt, DNS-01 via Route 53) or ACM on the NLB | DNS-01 needs IAM for Route 53 → pod identity |
| Egress to the internet | Docker Desktop NAT | NAT gateway per AZ (or one, accepting the AZ risk) | billed per hour **and per GB** — image pulls and Ollama/Gemini traffic go through it |
| Dependencies | ExternalName → `host.docker.internal` (PG, Redis, RabbitMQ, Qdrant) | RDS, ElastiCache, Amazon MQ (or in-cluster, §11); Qdrant in-cluster (StatefulSet, no AWS managed equivalent) | ExternalName → endpoint DNS of the managed service; TLS to RDS/ElastiCache/MQ (not used locally) |
| Secrets | Secret `movies-secrets` by hand; ESO demo from Moto (P11.4) | Secrets Manager + ESO | ESO authenticates with **EKS Pod Identity / IRSA** instead of static keys in `moto-credentials`; IAM policy is enforced |
| Pod → AWS identity | none (fake keys) | Pod Identity (or IRSA) per ServiceAccount | least-privilege policy from P11.4 becomes real |
| Metrics | in-cluster Prometheus agent → host Prometheus remote-write | same agent → Amazon Managed Prometheus or self-hosted | remote-write needs SigV4 auth for AMP |
| Images | built locally, `kind load` / local | ECR, pushed by CI | D2 = a (no push) would change: push needs OIDC → AWS role |
| IaC state | MinIO + `use_lockfile` | S3 + `use_lockfile`, KMS-encrypted bucket | same backend type; state encryption → KMS key provider |
| CD | plan → approval → apply in CI against a throwaway Moto (§8) | same chain against the real state, CI assumes a role via GitHub OIDC | the stale-plan check starts to work (shared state) |
| LLM | Ollama on the host (`qwen3:8b`, `nomic-embed-text`) | GPU node group or a managed model API | largest cost unknown (§12); out of scope |

## 11. Decision record: managed vs self-hosted (P11.7)

_Status: **accepted as proposed (owner, 2026-12-09)**. Paper decision: nothing deployed, prices in §12 partly unverified._

**Context.** Three stateful dependencies run on the host today. Criteria: operations (backups, upgrades, patching), failover, cost, observability, and how much the app depends on the component's durability.

| | PostgreSQL | Redis | RabbitMQ |
| --- | --- | --- | --- |
| Role in the system | **source of truth**: movies, outbox tables, review jobs, documents | cache + rate limiter (fail-closed → 503 on billable endpoints when down) | delivery only: outbox relay publishes, workers consume; producer side durable in `message_outbox` |
| Managed option | RDS PostgreSQL (+ read replica for `PG.readQuery`) | ElastiCache (Valkey/Redis OSS) | Amazon MQ for RabbitMQ |
| Self-hosted option | StatefulSet with an operator (e.g. CloudNativePG) | StatefulSet / single Deployment | RabbitMQ Cluster Operator, 3 replicas |
| Operations self-hosted | backups + PITR, failover, major upgrades, storage resize — all ours | small: data is disposable | quorum queues need 3 nodes; upgrades with feature flags; disk/memory alarms |
| Failover managed | Multi-AZ standby (≈2× instance price) | replica + auto-failover (extra node) | cluster deployment = 3 brokers (3× price) |
| Cost (§12, monthly) | ≈ $14 single-AZ micro; replica ≈ +$12 | ≈ $12 micro | ≈ $100 single `mq.m7g.medium`; cluster ≈ $300 |
| Observability | CloudWatch / Performance Insights; `postgres_exporter` still works against RDS | CloudWatch; `redis_exporter` works | CloudWatch; Prometheus plugin access limited (not checked) |

**Decision (accepted, owner 2026-12-09).**

1. **PostgreSQL → RDS.** It holds every invariant (ETag `version`, outbox atomicity). Losing it loses data; backups/PITR/failover are the hardest things to operate well. The app already splits writes (`PG.writeQuery`) and lag-tolerant reads (`PG.readQuery`), so a read replica maps directly.
2. **Redis → ElastiCache, smallest node.** Cheap, and because the rate limiter is fail-closed a Redis outage is a user-visible 503 on billable endpoints — worth a managed restart/failover for ≈ $12/month. Alternative accepted for a lab: in-cluster (data is disposable).
3. **RabbitMQ → self-hosted in the cluster (Cluster Operator, 3 replicas), revisit with load.** It is the most expensive managed item (≈ a third of the managed bill in §12), and the system already tolerates broker loss on the producer side (outbox). **Caveat:** messages already in the broker are not re-published if the broker loses them — review jobs would stay stuck until a reconciliation exists (P5.4b, proposed, not built). Choosing self-hosted makes P5.4b a prerequisite, not an option. Need to check: Amazon MQ quorum-queue support per deployment mode (our queues are quorum).

**Trade-offs.** Managed buys failover and patching with money and less control (versions, extensions, config parameters). Self-hosted RabbitMQ buys cost with on-call work the lab has not practised (P5 drills still open).

**Failure modes.** RDS: maintenance windows and Multi-AZ failover take tens of seconds — the pool and `/readyz` must ride it out (not tested). ElastiCache failover: limiter returns 503 for the duration. In-cluster RabbitMQ: a lost PVC / quorum loss drops in-flight messages → reconciliation needed.

## 12. Cost estimate (P11.7, calculation only — nothing is bought)

Owner: no AWS account, nothing will be paid; this is an exercise in reading price pages. **Region us-east-1** (same as `infra/envs/aws-emulated`), On-Demand, 730 h/month, USD, prices as found on 2026-12-09. Status: **official** = AWS page; **3rd-party** = aggregator, consistent across ≥ 2 sources; **unverified** = from memory or one source — check in the AWS Pricing Calculator before using the number.

### Unit prices

| Item | Price | Status / source |
| --- | --- | --- |
| EKS cluster (standard support) | $0.10 / h | official — aws.amazon.com/eks/pricing |
| EKS extended support | $0.60 / h | official — same page |
| EC2 `t4g.medium` (2 vCPU, 4 GiB, ARM) | $0.0336 / h | 3rd-party (holori, economize, vantage agree) |
| NAT gateway | $0.045 / h + $0.045 / GB processed | official for US East (Ohio) on aws.amazon.com/vpc/pricing; us-east-1 assumed equal — unverified |
| NLB | $0.0225 / h + $0.006 / NLCU-h | official for US East (Ohio), ELB pricing page; us-east-1 assumed equal — unverified |
| Public IPv4 address | $0.005 / h each | unverified (memory) |
| EBS gp3 | $0.08 / GB-month | unverified (memory) |
| RDS PostgreSQL `db.t4g.micro` single-AZ | $0.016 / h | unverified for us-east-1 (Frankfurt $0.019 per bytebase + sparecores) |
| RDS storage gp3 | $0.115 / GB-month | unverified (memory) |
| ElastiCache `cache.t4g.micro` | $0.016 / h | 3rd-party (US East; Valkey listed lower, ≈ $0.0128) |
| Amazon MQ RabbitMQ `mq.m7g.medium` single-instance | $0.1367 / h + $0.10 / GB-month storage | 3rd-party (acemq, citing the AWS price list); one source says ≈ $0.117 |
| Secrets Manager | $0.40 / secret-month | unverified (memory) |

### Minimal environment, monthly

Sizing (hypothesis): api ×2 (request 100m/128Mi, P9.5), worker ×1, Envoy, cert-manager, ESO, Prometheus agent, Qdrant → 2 × `t4g.medium`. One NAT gateway (single AZ — accepts the AZ risk), one NLB in 2 AZs.

| Line | Managed data (§11 all managed) | Self-hosted data |
| --- | ---: | ---: |
| EKS control plane | 73.00 | 73.00 |
| Nodes | 2 × t4g.medium = 49.06 | 3 × t4g.medium (PG/Redis/RabbitMQ in cluster) = 73.58 |
| Node EBS (20 GB each) | 3.20 | 4.80 + data PVCs 30 GB = 2.40 |
| NAT gateway (hourly only) | 32.85 | 32.85 |
| NLB (hourly only) | 16.43 | 16.43 |
| Public IPv4 (NAT 1 + NLB 2) | 10.95 | 10.95 |
| RDS micro + 20 GB | 13.98 | — |
| ElastiCache micro | 11.68 | — |
| Amazon MQ medium (single) + 20 GB | 101.79 | — |
| Secrets Manager (1 secret) | 0.40 | 0.40 |
| **Total / month** | **≈ $313** | **≈ $214** |
| **Per hour** | **≈ $0.43** | **≈ $0.29** |

Not included: NAT/NLB per-GB and capacity units (traffic-dependent), data transfer out, CloudWatch logs/metrics, ECR storage, RDS backups beyond the free allowance, Multi-AZ (RDS ≈ ×2), Amazon MQ cluster (×3 broker price → total ≈ $513), extended EKS support (+$0.50/h if the version is not upgraded in time).

**LLM is the unknown.** The agent (`qwen3:8b`) and embeddings run on Ollama on the host. On AWS that is a GPU node (a `g4dn.xlarge` class instance — price not checked; hundreds of dollars a month if always on) or a managed model API (per-token). It would likely exceed everything above; out of scope.

**Reading.** Fixed hourly items dominate: EKS + NAT + NLB + IPv4 ≈ $0.18/h before any workload. Amazon MQ alone is ≈ a third of the managed bill. For learning sessions the model is "apply → work 4 h → destroy": ≈ $1.7 per session for the managed variant, if destroy really leaves nothing (destroy procedure: §13).

## 13. Destroy procedure (P11.7)

_Status: written 2026-12-09, **not run yet** — predictions below are to be confirmed by the owner's run. Every command is run by the owner._

### Scope: what is destroyed and what is not

| Layer | Destroyed? | Why |
| --- | --- | --- |
| `deploy/k8s/external-secrets-demo` (kubectl) | yes, first | CRs not in Tofu; they need ESO's CRDs, so they go before ESO |
| `infra/envs/aws-emulated` (Moto: secret, version, policy, role, attachment) | yes | the "billable" layer in the cloud analogy |
| `infra/envs/kind` → `module.external_secrets` (Helm release) | yes, with `-exclude=module.platform` | recreated by `apply` in ~1 min |
| `infra/envs/kind` → `module.platform` (Envoy Gateway, cert-manager, 87 objects) | **no** | `prevent_destroy` on CRDs and Namespaces makes a plain `tofu destroy` **fail by design**; the platform is the app's only entry (P10.2). Cloud analog = deleting the EKS cluster — locally that is `kind delete cluster` (see "Full teardown") |
| MinIO state bucket + `infra/bootstrap` | **no** | `prevent_destroy` on the bucket; the state objects are kept (they hold empty resource lists after destroy) |

`-exclude` is OpenTofu-only (≥ 1.9; owner has 1.13.11). Like `-target`, it is an escape hatch: Tofu warns that the result may be incomplete — a plan made with it is reviewed for exactly what it says.

### Runbook

```bash
# 0. Shell setup (repo root). MinIO + Moto up, kind cluster running.
. infra/local/tofu-env.sh
k() { kubectl --context kind-movies "$@"; }   # function, not $K: zsh does not word-split variables

# 0a. Inventory BEFORE (keep the output for the comparison).
curl -s http://127.0.0.1:5050/moto-api/data.json | grep -o 'movies[-/]eso[a-z-]*' | sort | uniq -c
tofu -chdir=infra/envs/aws-emulated state list
tofu -chdir=infra/envs/kind state list | grep -v module.platform
helm --kube-context kind-movies list -A
k get crd -o name | grep -c external-secrets.io
k -n movies get secretstore,externalsecret,secret/eso-demo,secret/moto-credentials

# 1. Demo CRs (ExternalSecret owns Secret eso-demo → garbage-collected with it).
k delete -k deploy/k8s/external-secrets-demo

# 2. Moto resources: reviewed destroy plan, then apply exactly that plan.
tofu -chdir=infra/envs/aws-emulated plan -destroy -out=destroy.tfplan   # expect: 5 to destroy
tofu -chdir=infra/envs/aws-emulated apply destroy.tfplan
tofu -chdir=infra/envs/aws-emulated state list                          # expect: empty

# 3. Guard check (plan only, changes nothing): full destroy of envs/kind must FAIL.
tofu -chdir=infra/envs/kind plan -destroy                               # expect: error, prevent_destroy

# 4. ESO only.
tofu -chdir=infra/envs/kind plan -destroy -exclude=module.platform -out=destroy-eso.tfplan   # expect: 1 to destroy (helm_release)
tofu -chdir=infra/envs/kind apply destroy-eso.tfplan

# 5. Inventory AFTER.
curl -s http://127.0.0.1:5050/moto-api/data.json | grep -o 'movies[-/]eso[a-z-]*' | sort | uniq -c   # expect: nothing
helm --kube-context kind-movies list -A                                  # expect: no external-secrets
k get ns external-secrets                                               # see "predictions"
k get crd -o name | grep -c external-secrets.io                         # see "predictions"
tofu -chdir=infra/envs/kind plan                                         # expect: 1 to add (ESO), platform no changes

# 6. Plan files: unencrypted, may hold secret values (gitignored).
rm infra/envs/aws-emulated/*.tfplan infra/envs/kind/*.tfplan
```

**Re-create** (proves the teardown is reversible): `tofu -chdir=infra/envs/aws-emulated apply` (5 added) → `tofu -chdir=infra/envs/kind apply` (ESO, 1 added) → `k apply -k deploy/k8s/external-secrets-demo` → Secret `eso-demo` = `hello-from-moto-v1`.

### Predictions (to check, not facts)

1. Step 2: `5 to destroy`; `recovery_window_in_days = 0` deletes the secret immediately (otherwise it would stay "scheduled for deletion" and its name could not be reused for 30 days).
2. Step 3: plan fails with `Instance cannot be destroyed` for `module.platform.kubernetes_manifest.foundation[...]`.
3. Step 5: **namespace `external-secrets` stays** — Helm does not delete a namespace it created with `create_namespace` → a leftover, `k delete ns external-secrets` by hand. ESO CRDs: unknown whether the chart keeps them on uninstall (`helm.sh/resource-policy: keep` not checked) → the count answers it; leftover CRDs block nothing but are not "nothing left".
4. Step 5: the `moto-api/data.json` endpoint and its content format are assumed (Moto dashboard); if it does not exist, use the AWS CLI against `--endpoint-url http://127.0.0.1:5050` (`secretsmanager list-secrets --include-planned-deletion`, `iam list-roles`, `iam list-policies --scope Local`).
5. MinIO after the run: both state objects still exist with zero resources, plus every old version (no lifecycle rule) — intended.

### Full teardown (not part of the drill, irreversible locally)

`kind delete cluster --name movies` → state `envs/kind` describes objects that no longer exist; a later `plan` would want to create 87 + 1 and the root `import` blocks would fail on missing objects. Clean way: delete the `envs/kind/terraform.tfstate` object (or `tofu state rm` everything), re-create the cluster per P10.0, `install.sh`, then `tofu apply` adopts via `import`. MinIO + Moto: `docker compose -f infra/local/compose.yml --env-file infra/local/.env down -v` removes the volume with **all** state history; `infra/bootstrap/terraform.tfstate` then points at a missing bucket → delete it too. Recommended only when the lab is finished.

### What differs on real AWS (why destroy is the hard part there)

- **Objects created by Kubernetes, not by Tofu** keep billing after `tofu destroy` of the cluster: NLBs made by the AWS Load Balancer Controller for `type: LoadBalancer` Services, EBS volumes of dynamically provisioned PVCs, their ENIs/security groups. They also **block VPC deletion** → destroy hangs. Order: delete those Services/PVCs (or the Gateway) first, wait until the LB/volumes are gone, then destroy EKS, then the VPC.
- Deletion protections that must be set deliberately: RDS `deletion_protection` + `skip_final_snapshot` (a final snapshot keeps costing), Secrets Manager recovery window, S3 `force_destroy` for non-empty buckets, KMS key deletion window (7–30 days, billed meanwhile).
- Outside any state: CloudWatch log groups created by services, EBS snapshots, ECR images, Elastic IPs left unassociated.
- Proof of "nothing billable": tag every resource (`default_tags` in the provider) and list by tag (`aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=movies`) + Cost Explorer the next day; Tofu's empty state proves only what Tofu knew about.

## 14. Backup + PITR: lab vs RDS (phase C, 2026-12-14)

What phase C proved locally (`docs/progress/backup.md`) and what the managed service would take over (decision in §11: PostgreSQL → RDS).

| Concern | Lab (proved in C) | RDS |
| --- | --- | --- |
| WAL archiving | pgBackRest `archive-push`, `archive_timeout = 60 s` → RPO ≤ ~1 min; alerts `PgWalArchivingFailing` (seen live, ~6.6 min to fire) | continuous transaction-log backup to S3 every ~5 min → RPO ~5 min (AWS docs value, unverified here); not configurable |
| Base backups | by hand (`pgb --type=full`, `pg_basebackup`); **no schedule** | automated daily snapshot in a backup window + manual snapshots |
| Retention | `repo1-retention-full=2` → window = 2 fulls back (proved: 18 months of WAL expired in 0.5 s) | backup retention period 0–35 days; manual snapshots kept until deleted |
| PITR | restore a copy to :5440, target time, pause, inspect, promote (RTO 2–3 s for 1.2 GB + fresh backup) | restore creates a **new instance** (new endpoint) at a time in the retention window; RTO = instance creation + replay (minutes, size-dependent) — then the app must be re-pointed |
| Incremental | PG 17 block-level / pgBackRest file-level (C4) | snapshots are incremental at the storage level (EBS) — invisible to the user |
| Verify | `pgb verify`, `pg_verifybackup`, restore drill | nothing to verify by hand — but a restore drill is still the only proof (and the only RTO number) |
| Offsite / encryption | not done (one disk, `cipher: none`) | S3 in-region by default; cross-region automated backups + KMS encryption as options |

What stays ours with RDS: choosing RPO/RTO targets, the retention period, regular restore drills (a restored instance + data checks), the "accidental DELETE" procedure — RDS restores whole instances, so pulling rows back into the live DB (`docs/backup-restore.md` §3 step 6, incl. cache/ETag consistency) is the same work. Not emulated: Moto (P11) does not model RDS backups/PITR.

