# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-08 (session 25) · P11.5 CI and P11.6 CD (plan → approval → apply) green on GitHub; drills open

Branches `p11-iac` (PR #17, merged), `p11-cd` (PR #18, merged), `p11-6-results` (PR #19, merged), `p11-session-25-save` (this save, not pushed). Commits: `667fbba` (P11.5 workflow), `e55389c` (P11.5 docs), `f601ade` (P11.6 workflow), `e9e0f40` (P11.6 docs); `master` = `5a6f943`.

### Completed
- P11.5: `.github/workflows/ci.yml` — node (tsc, `npm test`, `k6:typecheck`), promtool, kubeconform, image build + trivy (report only, no push), tofu fmt/validate. Green on PR #17.
- P11.6: `.github/workflows/infra.yml` + `.github/scripts/tofu-encryption-env.sh` — PR = plan only; `master` = encrypted plan → artifact → approval in Environment `moto-ci` → sha256 check → apply of the saved plan → empty re-plan, against a throwaway Moto. Plan job moved out of `ci.yml`. Green on `master` (run 48093549409).
- Owner: Environment `moto-ci` (reviewer = owner, self-review allowed, `master` only) and repo secret `TOFU_PLAN_PASSPHRASE` created in the GitHub UI.
- Docs: `docs/progress/cloud.md` §7 (CI), §8 (CD); `current-phase.md`, roadmap, `CLAUDE.md` current state.

### Decisions (why: `docs/progress/cloud.md` §7–§8)
- Owner: CI `plan` with a local backend override + Moto service container (option a); D3 revised to **B** (a saved plan is bound to its state → CI plan can't be applied to the owner's MinIO state; whole chain in CI against a throwaway Moto, owner applies the local env); plan encryption via OpenTofu `TF_ENCRYPTION` (option i); plan job moved into `infra.yml`.
- Assistant: actions pinned by SHA (`git ls-remote`), images by digest (Docker Hub API); trivy from its image, not an action; kubeconform v0.8.0 sha256-verified; `-lockfile=readonly`; repo secret (not Environment secret: the plan job has no `environment`); one encryption script for both jobs (names live in the file metadata); hex-only passphrase; `apply` concurrency without cancel; artifact retention 1 day.

### Verification
- Assistant (sandbox): workflow YAML parses; local `promtool check/test rules` SUCCESS (3.16.0; CI uses 3.4.0); `tofu fmt -check -recursive infra` exit 0; `bash -n` + input rejection of the encryption script (empty / short / non-hex → exit 1); `TF_ENCRYPTION` syntax checked against OpenTofu v1.13.11 docs.
- Public GitHub API (no auth): PR #17 run — all 6 jobs success; PR #18 — `ci` success, `infra` plan success / apply skipped (by design); Environment `moto-ci` config as intended; run 48093549409 — every step of `plan` and `apply` success, artifact 11 550 B, ≈4.5 min waiting for approval; PR #19 and `master` `ci` success.
- **Not verified:** offline encryption test (declined); artifact actually encrypted (owner check with `gh run download` before 2026-12-09 15:26); `5 to add` / `5 added` lines (logs need auth); deliberate red run (P11.5); trivy findings in CI + gate; reject drill; stale-plan re-run drill; pending-apply superseding under job concurrency.

### Known issues
- trivy job is report-only: green says nothing about vulnerabilities.
- During `git switch` to `p11-cd` git printed `D .env.example` (sandbox cannot read the file); later `git status` showed nothing — owner to confirm with `git status --short .env.example`.
- Carried over: `LAB:` MinIO state holds secrets in plain text, no lifecycle for noncurrent versions, Helm chart pinned by version only, fake keys in `moto-credentials`, IAM not enforced; `kubectl` co-owns `envoy-gateway` `.spec.replicas`; owner: delete `infra/envs/aws-emulated/*.tfplan` and `infra/envs/kind/*.tfplan` (gitignored, may contain secrets); not verified from P11.4: `force-sync` vs backoff, fresh-cluster bootstrap; P10 open items (`phases.md` → Phase 10); collector config `c806dce` not validated; P5–P9 open items.
- Sandbox: no docker, no `~/.kube`, no local ports, no Tofu registry, no `gh` auth; `.env*` unreadable.
- Unanswered: Angular UI at the end of the project — for the app, the infra, or both.

### Next steps
1. Owner drills: P11.6 encryption check (before the artifact expires), Reject → `apply` not run, re-run only `apply` (stale plan); P11.5 red run (format error in a `.tf`), confirm `5 to add`, send the trivy table.
2. Assistant: record the drill results (`cloud.md` §7–§8); propose the trivy gate (`CRITICAL --ignore-unfixed` + `.trivyignore` with reasons).
3. P11.7 — docs: kind ↔ EKS mapping, managed vs self-hosted decision record (RDS / ElastiCache / Amazon MQ), cost estimate from public price pages, destroy procedure (`tofu destroy` leaves nothing in Moto/MinIO); then close P11.
