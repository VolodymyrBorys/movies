# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-08 (session 24) · P11 rescoped to "IaC + CD without a cloud"; P11.0–P11.4 done

Branch `p11-iac` (from `master` after the P10 merge), **not pushed**. Commits: `e6add72`, `213b429` (P11.0–1); `ec5118b`, `8d9316a` (P11.2); `b5a3802`, `4dd9d5a` (P11.3); `a9ee68f`, `b48ce15` (P11.4); + this save.

### Completed
- P11 scope revised (owner: no AWS account, no cost) → OpenTofu + MinIO (Chainguard image) + Moto + GitHub Actions; plan, decisions D1–D3 and steps in `current-phase.md`; `CLAUDE.md` current-phase line updated (owner-approved).
- P11.0: `infra/local/compose.yml` (MinIO + Moto 5.2.7, digests, 127.0.0.1), `tofu-env.sh`. P11.1: `infra/bootstrap` (state bucket + versioning, local state), S3 backend → MinIO with `use_lockfile`; lock + restore drills.
- P11.2: Envoy Gateway + cert-manager (87 objects) imported into `kubernetes_manifest` (`for_each` import, field manager `movies-platform-install`, certgen Job outside Tofu); drift drill (SSA conflict).
- P11.3: `infra/modules/platform` + `moved` blocks (0/0/0). P11.4: ESO v2.15.0 via `helm_release`, `infra/envs/aws-emulated` (secret + IAM in Moto), `deploy/k8s/external-secrets-demo`; value-update and Moto-restart drills.

### Decisions (why: `docs/progress/cloud.md`)
- Owner: OpenTofu/MinIO/Moto, repo public; D1 = a (import, no reinstall), D2 = a (CI build + scan, no push), D3 = b (plan artifact + approval, owner applies locally); Chainguard MinIO; P11.2 option A (`kubernetes_manifest` + import, certgen outside); drift drill → manual revert, `force_conflicts = true` rejected; P11.4: `hashicorp/helm`, CRs via kubectl/kustomize, scope secret + IAM (no S3).
- Assistant: phantom-diff normalization of Deployment `envoy-gateway` guarded by a precondition; `prevent_destroy` on CRDs/Namespaces; module without inputs; ESO release manifest rejected (namespace `default`, webhook TLS Secret in state); app secret `movies-secrets` stays out of ESO (Moto in memory).

### Verification
- Assistant (offline, no registry/cluster in the sandbox): `tofu console` checks of split/filter/keys/normalization/sha256 on local copies of the manifests. `tofu init/validate/plan`, docker, kubectl not runnable in the sandbox.
- Owner: MinIO/Moto health 200; bootstrap 2 added, re-plan no changes; lock drill (412 on `.tflock`), restore from bucket versioning (plan no changes); import 87 imported / 87 changed (state only), generations unchanged, re-plan no changes; drift `2 -> 1` + SSA conflict, manual revert; P11.3 87 moved, 0/0/0; P11.4 5 added, ESO synced `v1`; `v2` via `-/+` secret version; Moto restart → `SecretSyncedError`, Secret kept `v2`, plan 5 to add (`v1`), ESO recovered after 120 s (backoff 1…128 s).
- **Not verified:** `force-sync` skipping the backoff (annotated after the sync); ESO backoff base/cap; exact `v2` propagation latency; ESO poll during the `-/+` window; `plan` while state was deleted (restore drill); a fresh-cluster bootstrap (`install.sh` → `tofu apply`); `tofu fmt -check` not recorded.

### Known issues
- `LAB:` MinIO state holds secrets in plain text; no lifecycle for noncurrent versions; Helm chart pinned by version only; fake static keys in `moto-credentials`; IAM not enforced by Moto.
- `kubectl` co-owns `envoy-gateway` `.spec.replicas` after the drift drill (conflicts again if a manifest changes replicas).
- Owner: delete `infra/envs/aws-emulated/*.tfplan` (contain the secret value; gitignored).
- Carried over: P10 open items (`phases.md` → Phase 10 "Open at closure"); collector config `c806dce` not validated; `192.168.65.254` in policies; P5–P9 open items.
- Sandbox: no docker, no `~/.kube`, no local ports, no Tofu registry; `.env*` unreadable.
- Unanswered: Angular UI at the end of the project — for the app, the infra, or both (assistant advised against a UI that runs `tofu apply`).

### Next steps
1. Owner: push `p11-iac` when ready (not done by the assistant).
2. Assistant: propose the P11.5 CI plan (jobs, SHA-pinned actions, `permissions: contents: read`, backend for `plan` in CI: (a) local backend override + Moto service container — leaning, vs (b) MinIO + Moto in CI); nothing written before approval.
3. Then P11.6 (plan artifact + approval), P11.7 (docs, destroy procedure).
