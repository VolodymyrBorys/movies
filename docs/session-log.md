# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-08 (session 26) · P11.6 drills: artifact encryption and stale re-run done; reject drill open

Branch `p11-session-25-save` (from `master` = `5a6f943`), **not pushed**. Commits: `bc21718` (session 25 save); this save uncommitted. No code or workflow changes.

### Completed
- Session 25 save committed (`bc21718`).
- Owner, run 48093549409: log lines `Plan: 5 to add` → `Apply complete! Resources: 5 added` → re-plan `No changes` (closes the P11.5 "plan summary" and P11.6 "5 added" items).
- Owner: downloaded artifact `tfplan-aws-emulated` is encrypted (JSON envelope `encrypted_data`/`encryption_version`/`meta`, not a zip, no `hello-from-moto`).
- Owner: stale-plan drill — re-run of only `apply` (attempt 2, 16:40) applied the 15:26 plan again, `5 added`, re-plan empty. As predicted.
- Docs: `docs/progress/cloud.md` §7–§8 evidence, `current-phase.md`, `implementation-status.md`.

### Decisions
- None new. Finding recorded (why: `cloud.md` §8): in this setup Tofu's stale-plan check cannot fire (every apply starts from an empty state); an old reviewed plan is bounded only by the 1-day artifact retention + manual approval.

### Verification
- Owner (`gh`): `gh run download` + `head -c 4 | xxd` (`{"me`), `grep -c hello-from-moto` = 0, `unzip -l` fails, `jq 'keys'`; `gh run view 48093549409 --log | grep` (plan/apply/re-plan lines, both attempts); `gh run rerun --job 147573899782` + approval in UI → `attempt: 2`, `conclusion: success`.
- Assistant: no commands beyond `git`, `grep`, reading files; local `node` check that ICU reports `Europe/Kiev` even with `TZ=Europe/Kyiv` (unrelated UI question).
- **Not verified:** reject drill; P11.5 deliberate red run; trivy findings in CI + gate; whether a newer pending `apply` supersedes an older one; stale-plan failure with a shared state (local drill only); who approved (timing only).

### Known issues
- trivy job is report-only: green says nothing about vulnerabilities.
- `git status` prints `.env.example: Operation not permitted` (sandbox can't read it); owner to confirm the file is intact: `git status --short .env.example`.
- Owner side: `gh config set pager cat` was set this session; revert with `gh config set pager ""` if wanted. `/feedback` about "Europe/Kiev" in the Claude Code UI was cancelled twice (not sent).
- Carried over: `LAB:` MinIO state holds secrets in plain text, no lifecycle for noncurrent versions, Helm chart pinned by version only, fake keys in `moto-credentials`, IAM not enforced; `kubectl` co-owns `envoy-gateway` `.spec.replicas`; owner: delete `infra/envs/aws-emulated/*.tfplan` and `infra/envs/kind/*.tfplan` (gitignored, may contain secrets); not verified from P11.4: `force-sync` vs backoff, fresh-cluster bootstrap; P10 open items (`phases.md` → Phase 10); collector config `c806dce` not validated; P5–P9 open items.
- Sandbox: no docker, no `~/.kube`, no local ports, no Tofu registry, no `gh` auth; `.env*` unreadable.
- Unanswered: Angular UI at the end of the project — for the app, the infra, or both.

### Next steps
1. Owner, P11.6 reject drill: `gh workflow run infra.yml --ref master` → `plan` green → Review deployments → **Reject** → `gh run view <id> --json conclusion,jobs`. Expected: `apply` runs no step, run conclusion `failure`. (Artifact of that run expires after 1 day; not needed for the drill.)
2. Owner, P11.5 red run: branch `p11-5-red-drill`, unformatted line in `infra/envs/aws-emulated/main.tf`, draft PR → `tofu fmt + validate` red; close PR with `--delete-branch`. Then send the trivy table (`gh run view <ci run> --log | grep -A60 'Total:'`).
3. Assistant: record drill results (`cloud.md` §7–§8); propose the trivy gate (`CRITICAL --ignore-unfixed` + `.trivyignore` with reasons).
4. P11.7 — docs: kind ↔ EKS mapping, managed vs self-hosted decision record (RDS / ElastiCache / Amazon MQ), cost estimate from public price pages, destroy procedure (`tofu destroy` leaves nothing in Moto/MinIO); then close P11.
