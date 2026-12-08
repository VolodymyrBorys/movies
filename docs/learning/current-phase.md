# Current phase: P11 — AWS, Terraform, EKS and CI/CD

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P10 (Kubernetes networking, Gateway API, Envoy Gateway, TLS; closed with open items 2026-12-08): `docs/learning/phases.md` → Phase 10 (list "Open at closure"), `docs/progress/kubernetes.md` → P10.0–P10.6._

## Status (current since 2026-12-08; plan approved 2026-12-08)

- **P11.0 done 2026-12-08 (owner):** `infra/local/compose.yml` (+ `env.example`; `.env` generated with `openssl rand`, gitignored): Chainguard `minio` pinned by digest (`latest` of 2026-12-08 = MinIO `RELEASE.2026-12-07T00-10-36Z`, Chainguard builds from source; entrypoint `/usr/bin/minio`, user 65532 — the named volume worked, no permission issue), `motoserver/moto:5.2.7` (index digest, multi-arch; newest stable on PyPI/Docker Hub). OpenTofu 1.13.11 (Homebrew). Health: `/minio/health/live` and `/moto-api/` 200 (first `curl` 1 s after `up` got an empty reply — not ready yet).

- **P11.1 done (owner, 2026-12-08):** `infra/bootstrap/` (local state; aws provider 6.75.0 → MinIO): bucket `movies-tofu-state` + versioning created, re-`plan` = no changes (MinIO returns every bucket attribute the provider reads — no phantom drift). `infra/envs/kind/` on the S3 backend (`use_lockfile`), `terraform_data.drill` = v1 applied. **Lock drill passed:** while `apply` waited at its prompt, a second `plan -lock-timeout=0s` failed with `Error acquiring the state lock` — `PutObject` of the `.tflock` → **412 PreconditionFailed** (MinIO honours `If-None-Match`; SeaweedFS fallback not needed); Lock Info showed operation/host/time; after `no` the lock was released and `plan` passed. The `.tflock` version history records every lock as a PUT + DEL marker pair (apply held it 09:38:37 → 09:39:07); the rejected 412 attempt left no version. **Restore drill passed:** state v2 applied → `mc rm` (delete marker; `mc` = Chainguard `minio-client` pinned by digest, run in the compose network) → `mc cp --version-id <last PUT>` onto the same key → `plan` = no changes, same resource id. Not shown: the `plan` while the state was deleted (expected `1 to add` — applying it would have created a duplicate). `LAB:` no lifecycle rule for noncurrent versions.

- **P11.2 import done (owner, 2026-12-08):** option A (`kubernetes_manifest` + `for_each` import, field manager `movies-platform-install`, certgen Job outside Tofu). First plan had two phantom diffs in Deployment `envoy-gateway` (`1024Mi` vs server `1Gi`, `imagePullSecrets: []` vs absent) → normalized with a precondition. Apply: 87 imported, 87 changed (manifest written to state), drill destroyed; Deployment generations unchanged; re-plan = no changes. Details: `docs/progress/cloud.md` §4.

- **P11.2 drift drill done (owner, 2026-12-08):** `kubectl scale --replicas=2` → `kubectl Update scale` owns `.spec.replicas` → `plan` showed only `2 -> 1` → `apply` failed with an SSA field manager conflict (predicted). Owner chose manual revert (option a) over a temporary `force_conflicts = true` (applies to all 58 objects, risk of overriding HPA/cainjector) → `plan` = no changes; `kubectl` stays co-owner of `replicas`. `install.sh` header: fresh-cluster bootstrap only.

- **P11.3 done (owner, 2026-12-08):** `infra/modules/platform` (no inputs: versions/pins/normalizations coupled; output `import_ids`), root `envs/kind` = module call + root-only `import` + `moved` blocks. Plan `0/0/0` with 87 × `has moved to`; apply rewrote state addresses only; re-plan no changes. One caller → mechanics only, reuse comes with a second environment.

- **P11.4 sync works (owner, 2026-12-08):** owner approved provider `hashicorp/helm`, CRs via kustomize/kubectl, scope secret + IAM (no S3). ESO v2.15.0 custom endpoint confirmed in source + docs (`AWS_SECRETSMANAGER_ENDPOINT`). Release manifest rejected (namespace `default`, webhook TLS Secret would land in Tofu state) → `helm_release` chart 2.15.0 (`infra/modules/external-secrets`, version-pinned only, `LAB:`). `infra/envs/aws-emulated`: 5 added in Moto (secret, version, policy, role, attachment). ESO pods ready; `deploy/k8s/external-secrets-demo` applied: SecretStore Valid; ExternalSecret first `SecretSyncedError` (created before its store: 2 × `could not get secret data from provider` in the same second), synced by the controller's retry without intervention → Secret `eso-demo` = `hello-from-moto-v1` (pod → `host.docker.internal:5050` → Moto works).

- **P11.4 done (owner, 2026-12-08):** value update via Tofu → secret version `-/+` (immutable versions), ESO picked up `v2` within `refreshInterval`. Moto restart: ExternalSecret `SecretSyncedError`, Secret kept `v2`; `plan` = 5 to add with `v1` (the `-var` value lives only in state; recovery rebuilds code); new secret ARN after re-create; ESO recovered 120 s after `apply` because of exponential backoff (retries 1…128 s), not after 30 s; `force-sync` not proven (run after the sync). Details `docs/progress/cloud.md` §6.

- **P11.5 workflow green (2026-12-08):** `.github/workflows/ci.yml` (`667fbba`): node (tsc, `npm test`, `k6:typecheck`), promtool, kubeconform, image build + trivy (report only), tofu fmt/validate, `plan` for `aws-emulated` against a Moto service container with a local backend override (owner: option a). Actions pinned by SHA, images by digest, `contents: read`. PR #17 merged by the owner; all six jobs green (public GitHub API). `plan` = `5 to add` confirmed from the log (owner, session 26). Open: deliberate red run (format error), trivy gate after reading the first report. Details `docs/progress/cloud.md` §7.

- **P11.6 chain works (2026-12-08):** D3 revised to **B** (owner): a saved plan is bound to its state, so a CI plan cannot be applied to the owner's MinIO state; the whole chain runs in CI against a throwaway Moto, the owner applies the local environment by hand. `.github/workflows/infra.yml`: PR = plan only; `master` = plan encrypted with OpenTofu `TF_ENCRYPTION` (pbkdf2 + aes_gcm, secret `TOFU_PLAN_PASSPHRASE`) → artifact (1 day) → `apply` gated by Environment `moto-ci` (owner reviewer, `master` only) → sha256 check → apply of the saved plan → empty re-plan. Plan job moved out of `ci.yml`. Run 48093549409 (`c51e02d`, PR #18): all steps green, ≈4.5 min waiting for approval.

- **P11.6 drills (owner, session 26, 2026-12-08):** `5 to add` → `5 added` → `No changes` read from the log; downloaded artifact is encrypted (JSON envelope `encrypted_data`/`encryption_version`/`meta`, not a zip, no secret string); stale-plan re-run of only `apply` (attempt 2) applied the old plan again — as predicted: every apply starts from an empty state, so Tofu's stale check cannot fire; protection = 1-day retention + approval. Open: reject drill. Details `docs/progress/cloud.md` §8.

**Next task:** owner drills (P11.6: reject; P11.5: red run, trivy report → gate), then P11.7 — docs (kind ↔ EKS mapping, managed vs self-hosted decision record, cost estimate, destroy procedure).

## Revised scope — "IaC + CD without a cloud" (owner, 2026-12-08)

**No AWS account, no cost** (owner). The original scope below stays as the reference of what the cloud version would involve; this section is the plan that is executed.

Owner decisions (2026-12-08):

- Tools: **OpenTofu** (not Terraform), **MinIO** (S3-compatible state backend), **Moto** server (AWS API emulator, Apache-2.0, no account). Repository is public (GitHub Actions free).
- D1 = **a**: existing platform resources from `deploy/k8s/platform/install.sh` are brought under OpenTofu by `import`, the kind cluster is not re-created (where an import into the chosen resource type is impossible, say so before reinstalling anything).
- D2 = **a**: CI builds and scans the image only; no push to a registry (push to GHCR would publish the image).
- D3 = **b**: CD = CI publishes the `tofu plan` as an artifact + GitHub Environment with manual approval; `apply` is run by the owner locally. GitOps (Argo CD / Flux) is an optional later step. Self-hosted runner rejected: on a public repo a fork PR could run code on the owner's machine. **Revised at P11.6 (owner, 2026-12-08) → B:** plan → approval → apply of the same plan file in CI against a throwaway Moto (a CI plan cannot be applied to the owner's state); the owner still applies the local environment.

What emulation does **not** cover (record as open items, `LAB:` in code): IAM is not enforced (least privilege only described), no VPC/NAT/security-group networking, no EKS (kind stands in: no node groups, IRSA/Pod Identity, VPC CNI), no RDS/ElastiCache/Amazon MQ (paper decision record only), no OIDC → AWS. A green `plan` against Moto is not proof it works on AWS.

### Facts checked before P11.0 (web search, 2026-12-08)

1. **MinIO: confirmed.** Community Docker images stopped 2025-10-23, community edition is source-only, repo in maintenance mode (announced 2025-12-03; security fixes case by case); last official image `RELEASE.2025-09-07T16-13-09Z` (per a mirror, unverified). Alternatives: Chainguard `minio` image (third-party build), build from source, SeaweedFS / Garage. **Owner decision (2026-12-08): Chainguard `minio` image, pinned by digest**; if the P11.1 lock drill shows no conditional-write support → SeaweedFS.
2. **OpenTofu `use_lockfile`: since 1.10** (official 1.10 docs; one vendor page says 1.8 — ignored). The lock is a `.tflock` object written with S3 conditional writes (`If-None-Match`): **the S3 store must support conditional writes**, otherwise locking silently doesn't lock — the P11.1 concurrent-plan drill is the proof for the chosen store.
3. **ESO custom endpoint: plausible, not confirmed.** A community setup points ESO at LocalStack via controller env vars for the Secrets Manager / STS endpoints; exact names not confirmed in official ESO docs, nothing found for Moto. Check at P11.4.

### Steps

| Step | Scope | Proof |
| --- | --- | --- |
| P11.0 | `infra/local/compose.yml`: MinIO (or replacement) + Moto server, images pinned by digest; owner installs OpenTofu | `tofu version`; MinIO/Moto health |
| P11.1 Remote state | S3 backend → MinIO, `use_lockfile`, bucket versioning | two concurrent `tofu plan` → second fails on the lock; restore the previous state version from bucket versioning |
| P11.2 Platform under Tofu | providers `helm`/`kubernetes` (kind context) take over `install.sh` resources (cert-manager, Envoy Gateway, namespaces) via `import` | `plan` = no changes after import; drift drill: `kubectl` edit → `plan` shows it → `apply` restores |
| P11.3 Modules | `infra/modules/platform` + root `infra/envs/kind`; provider versions locked (`.terraform.lock.hcl`) | `validate`, `fmt -check`; no-change `plan` after the refactor (`moved {}`, no recreate) |
| P11.4 AWS-shaped resources via Moto | root `infra/envs/aws-emulated`: S3 bucket, IAM role + policy, Secrets Manager secret → External Secrets Operator in kind syncs it into a Secret | Secret appears in `movies`; `LAB:` IAM not enforced |
| P11.5 CI (GitHub Actions) | typecheck, `npm test`, `k6:typecheck`, `promtool test rules`, `k8s:validate`, image build + trivy, `tofu fmt/validate` + `plan` for `aws-emulated` (Moto service container); actions pinned by SHA, `permissions: contents: read` | green run on a PR; deliberate format error → red run |
| P11.6 CD (D3 = b) | plan artifact + GitHub Environment with manual approval; owner applies locally | approval gate visible on a run; applied plan = reviewed artifact |
| P11.7 Docs | `docs/progress/cloud.md`: kind ↔ EKS mapping, managed vs self-hosted decision record (RDS / ElastiCache / Amazon MQ), cost estimate from public price pages, destroy procedure | `tofu destroy` leaves nothing in Moto/MinIO (listed) |

Every `tofu apply`, `kubectl`, docker command is run by the owner.

Known risks: losing the MinIO bucket = losing state (Tofu forgets resources) → versioning + restore procedure in P11.1; state holds secrets in plain text in MinIO (`LAB:`).

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-08)

### Phase 11 — AWS, Terraform, EKS and CI/CD

**Why.** Learn how the same system maps to cloud primitives and how to manage infrastructure as reviewed, reproducible code.

**Prerequisites.** P9, P10.

**Scope.**

- Terraform fundamentals: remote state (S3 + locking), modules, `plan` review, drift.
- VPC (public/private subnets, NAT — cost aware), security groups, IAM least privilege, pod-level IAM (IRSA or EKS Pod Identity).
- EKS cluster + node groups; deploy P9/P10 manifests.
- Managed vs self-hosted comparison with a written decision: RDS PostgreSQL (+ read replica) vs StatefulSet; ElastiCache vs Redis in cluster; Amazon MQ vs RabbitMQ in cluster. Criteria: operations, failover, cost, observability.
- Secrets: AWS Secrets Manager + External Secrets (or equivalent).
- CI/CD: typecheck, tests, image build/scan/push (ECR), `terraform plan` on PR, manual approval for `apply`, deploy via OIDC (no long-lived keys).
- Budget alarms; destroy procedure after each session.

**Expected outcomes.** Reproducible cloud environment from code; documented cost per hour; a managed-vs-self-hosted decision record.

**Verification.** `terraform validate`/`plan` in CI; smoke tests and k6 against the cloud endpoint; `terraform destroy` leaves nothing billable.

> Safety: every `terraform apply`, `kubectl apply` and cloud action is run by the owner, never automatically by an assistant.
