# Current phase: P11 — AWS, Terraform, EKS and CI/CD

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P10 (Kubernetes networking, Gateway API, Envoy Gateway, TLS; closed with open items 2026-12-08): `docs/learning/phases.md` → Phase 10 (list "Open at closure"), `docs/progress/kubernetes.md` → P10.0–P10.6._

## Status (current since 2026-12-08; plan NOT yet proposed)

Nothing started. Before any plan: this phase is the first with **real cost and real credentials** (AWS account, IAM, billing). Owner decisions needed first (to be proposed): which AWS account / region, budget ceiling + alarm, who runs `terraform apply` (owner only — see the safety note below), state backend, whether EKS at all vs a cheaper first step (the plan text below lists EKS + managed services; cost per hour must be estimated before anything is created).

**Next task:** propose the P11 plan (facts to check first, decisions with alternatives and cost, steps) — owner approves before any file is written.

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
