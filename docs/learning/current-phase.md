# Current phase: P5 live drills (RabbitMQ messaging and workers — open items)

_Read at session start. Chosen by the owner 2026-12-12. P5 implementation, guarantees, failure modes and open items: `docs/progress/messaging.md` (record drill results there); P5 steps: `docs/learning/phases.md` → Phase 5. Previous: P1 open-items round closed with open items 2026-12-12 (`phases.md` → Phase 1)._

**Goal:** turn the P5 "not verified" list into recorded live evidence: graceful shutdown (P5.6), worker/broker outages with their alerts (5.5f) and real inhibition (P1.1), redelivery after a crash (P5.7a), superseded jobs and the DLQ path (P5.4 live run, P5.7b). Short drills first; the ~8 min DLQ drill is optional.

**Prerequisite:** kind workload stopped (its `movies-worker` is a second consumer on `reviews.generate` — found 2026-12-12). Check: `rabbitmqctl list_queues -p / name consumers | grep reviews.generate` → 1 while the host worker runs. Host: `npm run dev`, Prometheus/Alertmanager up, `node scripts/watch-alerts.ts` for the alert drills.

No code changes planned; findings become separate approved tasks.

**Next task (2026-12-12):** D1 — owner runs A and B (commands: `docs/progress/messaging.md` → P5.6 "Live exercise"; pick two movie ids with `select id from movies order by random() limit 2`), pastes worker log lines (`draining`/`drained`/`Review*`) + `select id, status, attempts from review_jobs order by created_at desc limit 2`; assistant records the result in `messaging.md`.

## Drills

- [ ] **D1 SIGTERM drain (P5.6)** — A: `REVIEW_GENERATOR=fake REVIEW_FAKE_LATENCY_MS=10000`, POST review, Ctrl+C within ~5 s → drained, `aborted false`, job `succeeded`. B: latency 60000, Ctrl+C after ~3 s → after 25 s `shutdown_released`, `aborted true`, job `queued` with attempts 0; restart (stub) → `succeeded`, attempts 1. ~2 min.
- [ ] **D2 worker stopped + superseded (5.5f, P5.4)** — stop the worker; POST review for movie X, then PATCH X (new version); POST review for movie Y. Expect `WorkerDown` (~75 s), `ReviewConsumersMissing` firing in Prometheus but suppressed by `WorkerDown` in Alertmanager (first real inhibition proof). Start the worker → X's job `superseded` (no generation), Y's `succeeded`; alerts resolve. ~3 min.
- [ ] **D3 broker stopped (5.5f, P5.7c)** — stop RabbitMQ; POST 3 reviews → API answers 202 (never touches the broker), rows wait in `message_outbox`; `RabbitMqDown` (~75 s); worker stays up and reconnects. Start RabbitMQ → all 3 published and `succeeded`, no lost or duplicate jobs. ~3 min.
- [ ] **D4 crash before ack (P5.7a)** — latency 30000, POST review, `kill -9` the worker mid-generation; restart (stub) → redelivery, `lease_busy` until the 120 s lease expires, then takeover → `succeeded`, attempts 2 (accepted billable duplicate). ~3 min.
- [ ] **D5 (optional) poison → DLQ (P5.7b, P5.4)** — `REVIEW_FAKE_FAILURE_RATE=1`: retry tiers 10s/30s/2m/5m → after 5 attempts job `failed`, message in `reviews.generate.dlq`, `ReviewDeadLetterQueueNotEmpty` fires. ~8 min passive.
- [ ] **Closure** — `messaging.md` (Verified vs not, Status, Open items), `phases.md` Phase 5, roadmap, `implementation-status.md`, `CLAUDE.md` if needed.

Not in this round: P5.4b reconciliation (code, plan first), P5.7d/e prefetch and throughput (perf runs), pre-Gemini items.
