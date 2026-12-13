# Messaging (P5): RabbitMQ, outbox relay, async review worker

_Last updated: 2026-11-27 (P5.8, phase closed) · merged to `master` in PR #1 (`32f2b53`) · Code is the source of truth._
_Started 2026-11-23 on branch `p5-rabbitmq`. Plan and owner decisions: `docs/learning/phases.md` → Phase 5. No live Gemini: the review generator is mocked in tests and stubbed by default at runtime (`src/modules/rag/gemini-stub.ts`); `REVIEW_GENERATOR=fake` gives configurable latency / 503 share for manual runs._

"owner" = verified by the repository owner outside the assistant sandbox (the sandbox can't reach local ports: integration, route and live runs are the owner's).

## Summary

### Architecture

```
POST /v1/movies/:id/review (API, never talks to the broker)
  └─ one PG.transaction: review_jobs (queued, movie_version) + message_outbox (review.requested)
     → 202 + Location: /v1/review-jobs/:id      (200 if already succeeded for this version)

worker process (npm run worker, SERVICE_NAME=movies-worker, /metrics :3002)
  outbox relay:  message_outbox ──SKIP LOCKED + lease 30 s──▶ ConfirmChannel
                 publish persistent + mandatory → confirm → published_at   (returned / nack / timeout → backoff, PG dead-letter after 20)
                       │
                       ▼
  movies.events (topic) ──review.requested──▶ reviews.generate (quorum, delivery-limit 10, prefetch 1 ollama / 4 gemini|fake)
                                                 │  consumer: claim job under row lock + per-claim lease token (120 s)
                                                 │  generate (deadline 90 s) → complete / release / fail (guarded)
                    retry copy (confirmed) ◀─────┤  transient → reviews.generate.retry.{10s,30s,2m,5m} ─TTL─▶ back
                                                 └─ permanent / exhausted / invalid → nack(false) → movies.dlx → reviews.generate.dlq

GET /v1/review-jobs/:id (primary) → status + result
```

### Guarantees and how they are achieved

| Guarantee | Mechanism | Evidence |
|---|---|---|
| No lost event between the DB write and the broker | Transactional outbox; a row is marked only after a publisher confirm; `mandatory` + `basic.return` → an unroutable message is retried, not dropped | unit + int (`outbox-relay.int.test.ts`); live returned → retry → published (owner, 2026-11-25) |
| At-least-once delivery to the consumer | Persistent messages, quorum queues, manual ack after the DB outcome; retry = confirmed copy, then ack; dead-lettering `at-least-once` + `reject-publish` | unit + int on a real broker (`review-topology.int.test.ts`, vhost `movies_test`) |
| Idempotent handling of duplicates | The job row decides (status, lease, attempts, version); stable AMQP `messageId`; guarded UPDATEs (`locked_by = <leaseToken> AND status = 'running'`) | unit + deterministic concurrent-claim int test |
| Bounded retries | DB `attempts` (max 5, counted at claim) + broker `x-delivery-limit` 10 for crash loops; relay: 20 attempts | unit + int (delivery-limit → DLQ observed) |
| No billable call for stale requests | `superseded` when `movies.version` changed | unit |
| Graceful shutdown without losing or double-counting work | `basic.cancel` → drain 25 s → abort → `releaseForShutdown` (attempt refunded) → requeue | unit + int (owner); live not run |
| Operability | Worker `/metrics`, 8 alerts in group `messaging` (DLQ > 0, consumers = 0, worker / broker down, backlog), dashboard "Movies Worker (P5)" | promtool tests; targets scraped (owner); no alert fired live |

Accepted costs (owner decisions): a crash between generation and storing the result → regenerated after the lease (billable duplicate); double retry layers (3 in-process × 5 attempts = up to 15 calls per job) until real Gemini is enabled; no ordering guarantee across retries.

### Failure modes (overview)

Details and the full tables: P5.0 (connection), P5.3 (relay), P5.4 (consumer), P5.6 (shutdown) below.

| Failure | Outcome | Detection |
|---|---|---|
| Broker down | API unaffected (events wait in `message_outbox`); worker reconnects (startup: exit 1 after ~15 s) | `RabbitMqDown`, `MessageOutboxBacklogTooOld` |
| Worker down | Messages wait in `reviews.generate`; jobs stay `queued` | `WorkerDown`, `ReviewConsumersMissing`, `ReviewQueueBacklog` |
| Consumer crash mid-job | Redelivery → `lease_busy` until the lease expires → takeover (attempt spent, possible billable duplicate) | `review_deliveries_total{outcome="lease_busy"}` |
| Poison / permanently failing message | `failed` + DLQ | `ReviewDeadLetterQueueNotEmpty` |
| Outbox row dead-lettered by the relay (PG) | Job stuck `queued` (never reaches the broker DLQ) | `MessageOutboxDeadLetters`; manual SQL (P5.4) |
| Message dead-lettered while the job is not terminal | Job stuck `queued`/`running` (LAB, review finding 1) | DLQ alert; reconciliation P5.4b (2026-12-13): re-enqueued after 15 min without a state change, failed after 3 re-enqueues; manual SQL (P5.4) still works |
| Consumer topology error (406) | Consumer retries every 5 s; relay keeps running | `ReviewConsumersMissing` |
| SIGTERM | Drain (see P5.6) | logs "Review consumer drained" |
| SIGKILL / force exit | Same as crash mid-job | as above |

### Verified vs not verified

- **Verified:** `tsc`, unit 418/418 (assistant); integration incl. real broker (owner, after every step); mutation checks for every step (P5.0 4, P5.3 7, P5.4 7 + 5, P5.5 7 + 6 rule mutations, P5.6 9); live: ping, publish path (returned → retry → published), startup with the broker stopped, worker `/metrics` scrape, broker per-queue series.
- **Not verified (owner skipped, 2026-11-27):** P5.4 live run (stub → succeeded, fake → tiers → DLQ, superseded); 5.5f drills (no alert has fired live, dashboard never rendered; series `rabbitmq_global_messages_redelivered_total`, `..._dead_lettered_{delivery_limit,expired}_total` unconfirmed); P5.6 live SIGTERM exercise; all P5.7 exercises (below).
- **Not covered by automated tests:** `src/worker.ts` wiring (startup order, recovery `setup`, shutdown order, force-exit timer).

### Open items

1. ~~**P5.4b reconciliation**~~ — implemented 2026-12-13 (owner-approved), see "P5.4b — reconciliation of stuck review jobs". Open: integration tests (owner), live drill (dead-letter an outbox row → job re-enqueued within ≤ 25 min).
2. **P5.7 exercises, not run** — most valuable first: (a) crash the consumer before ack → redelivery, handler idempotent; (b) poison message → DLQ after N attempts, alert fires (= the 5.5f DLQ drill); (c) kill the broker mid-publish → no lost events; (d) prefetch 1 vs 50; (e) throughput vs queue type / payload size.
3. Re-queue the outbox rows dead-lettered during P5.3 (SQL in P5.4 → Verification).
4. Before real Gemini: collapse the double retry layers; decide `Retry-After` on 202.
5. ~~`message_outbox` retention: published rows are never deleted; the backlog query scans the table every 10 s (P3 topic).~~ Resolved by P3.1c (`src/workers/outbox-retention.ts`: done rows of both outbox tables older than 7 days deleted every 10 min) — noted 2026-12-12.
6. ~~`retryDelayMs` 5 min cap is dead code~~ (removed 2026-12-13 in relay + cache-invalidation; effective cap 256 s unchanged); `ReviewQueueBacklog` threshold (50) is a guess; `FOR UPDATE` int-test mutation not reported.

## Status

| Step | State |
|---|---|
| P5.0 broker + config + connection | done: unit-tested; live `scripts/rabbitmq-ping.ts` OK (owner, 2026-11-23); Prometheus target `rabbitmq` UP after `rabbitmq-plugins enable rabbitmq_prometheus` (owner, 2026-11-23; the plugin is off by default in Homebrew, management on :15672 is a different plugin) |
| P5.1 schema (`review_jobs`, `message_outbox`) | done: migration `1795432527618_review_jobs_message_outbox.sql`; integration 36/36 and `migrate:up` on the app DB (owner, 2026-11-23); up → down → up on a disposable DB not reported |
| P5.2 API (`202` + job, `GET /v1/review-jobs/:id`) | done (2026-11-23): `tsc` 0, unit 282/282 (assistant); `src/routes` and `npm run test:integration` incl. `review-jobs.int.test.ts` (10 concurrent POSTs → 1 job, 1 message) green (owner); no mutation check |
| P5.3 outbox relay (publisher confirms) | done (2026-11-23): `tsc` 0, unit 322/322 (assistant); `npm run test:integration` green incl. `outbox-relay.int.test.ts`, worker start + Ctrl+C shutdown against the local broker OK (owner); live publish path (returned → retry, temporary queue → published) passed (owner, 2026-11-25) |
| P5.4 consumer + topology (quorum, retry TTL queues, DLX/DLQ) | done (`77f976d`, 2026-11-27): unit 384 → 388, 7 + 5 mutation checks caught (assistant); integration incl. broker in vhost `movies_test` green before and after the review fixes (owner). Review findings 2–6 fixed, 1 documented as a LAB limitation. Live run not done (unverified) |
| P5.5 metrics, alerts, dashboard | done (`d460ca0`, `30d4838`, 2026-11-27): 5.5a–b worker `/metrics` + relay/consumer metrics — unit 403/403, 7 mutation checks (assistant); `metrics-server.test.ts`, `src/routes`, live scrape OK (owner). 5.5c–e scrape jobs, 8 alerts, dashboard — promtool check + tests green, 5 rule mutations caught (assistant); targets scraped, consumers series confirmed (owner). 5.5f drills skipped by the owner: alerts never fired live, dashboard not rendered — unverified |
| P5.6 graceful shutdown | done (`7f51ae6`, 2026-11-27): `tsc` 0, unit 418/418, 9 mutation checks caught (assistant); `npm run test:integration` green incl. `releaseForShutdown` (owner); live SIGTERM exercise not run (unverified) |
| P5.7 exercises | skipped by the owner 2026-11-27 (not run; see Open items 2) |
| P5.8 this document | done 2026-11-27 (summary above; per-step sections below kept as reference) |

## P5.0 — what exists

| File | Role |
|---|---|
| `src/config/rabbitmq.ts` | Optional `RABBITMQ_URL` (`amqp://` / `amqps://` with a host). Unset → `rabbitMqConfig === null`; invalid → fail fast; the URL is never put into errors (may carry a password). |
| `src/infrastructure/rabbitmq.ts` | `connectRabbitMq({ url, connectionName, setup })`: amqplib 2.x built-in recovery + logging of every lifecycle event (never the URL). |
| `scripts/rabbitmq-ping.ts` | Manual live check: connect, print broker version, open/close a channel, disconnect. Declares and publishes nothing. |
| `observability/prometheus/prometheus.yml` | New scrape job `rabbitmq` → `host.docker.internal:15692`. |

Dependency: `amqplib@^2.4.1` (owner, 2026-11-23; ships its own TypeScript types — `@types/amqplib` removed by the owner because it describes the 0.10 API).

### Decisions

- **Built-in recovery instead of a hand-written reconnect loop** (deviation from the original plan wording "connection with reconnect/backoff", same intent). amqplib ≥ 2.0 has opt-in recovery; its changelog for 2.2–2.4.1 lists fixed races a hand-written loop would have to rediscover (connection lost while `setup` runs, throwing listeners ending recovery, `close` during setup). The mechanism stays explicit where it matters: channels, topology and consumers are recreated by our `setup` on every (re)connect.
- **Retry budget:** startup — 5 retries (≈ 0.5 + 1 + 2 + 4 + 8 s ± 20% jitter ≈ 15 s), then `connect` rejects and the worker exits (a wrong URL fails the start instead of hanging). Once connected — retry forever, delay capped at 30 s.
- **`waitForConnect: false` + listeners first:** failed attempts during startup are logged, and an `error` listener exists before any socket event (without it, a socket error is an uncaught exception that kills the process even though recovery would reconnect).
- **The API process never connects to the broker** (owner decision 5): the relay and consumers run in the worker process, so a broker outage doesn't touch `/readyz` or `POST` — events wait in the outbox.

### Failure modes (by design)

| Situation | Behaviour |
|---|---|
| Broker down at worker start | 5 logged retries, then exit 1 |
| Broker restarts while connected | `disconnect` → backoff → `connect` → `setup` re-run; unacked messages are redelivered by the broker (consumers must be idempotent) |
| `setup` fails permanently (e.g. queue redeclared with different arguments → `PRECONDITION_FAILED`) | Counted as a failed connect and retried forever: an endless reconnect loop in the logs, not a crash. Watch for it; P5.5 adds a metric. |
| Broker memory/disk alarm | `blocked` logged; publishes stall until `unblocked` (consumers keep working) |
| Publishes in flight when the connection drops | Lost from the channel's point of view; the relay (P5.3) marks outbox rows only after a confirm, so they are republished |

### Verification

- Assistant (2026-11-23): `npx tsc -p .` exit 0; unit tests 282/282 without `src/routes` (13 new: `src/config/rabbitmq.test.ts`, `src/infrastructure/rabbitmq.test.ts`); `promtool check config observability/prometheus/prometheus.yml` SUCCESS. Mutation checks, all caught: no `error` listener; listeners attached after the first connect; unbounded startup retries; URL in the log context.
- Fix after the owner's first ping run: `connectRabbitMq` defaulted to the root logger, which imports `env.ts` → a broker-only script failed with "PG_DATABASE … undefined". The logger is now a required option; the ping script brings its own. Checked: `env -i … node scripts/rabbitmq-ping.ts` without `PG_*` reaches the connect attempts (EPERM in the sandbox, retries logged).
- Owner (2026-11-23): `node --env-file-if-exists=.env scripts/rabbitmq-ping.ts` against the local broker — OK.
- Not verified: recovery behaviour against a real broker (stop/start during a run), the Prometheus target `rabbitmq` UP.

## P5.1 — schema

`review_jobs`: one row per review request. Statuses `queued → running → succeeded | failed | superseded` (transient error: `running → queued`). Invariants enforced by CHECKs: lease (`locked_by`/`locked_until`) exists iff `running`; `review` + `model` exist iff `succeeded`; `finished_at` iff terminal. Partial unique index on `(movie_id, movie_version)` for `queued/running/succeeded` → dedupe of concurrent POSTs via `ON CONFLICT ... DO NOTHING`; `failed`/`superseded` allow a new job. FK to `movies` with `ON DELETE CASCADE` (+ index on `movie_id`, otherwise every movie delete seq-scans the jobs); a consumer that finds no job acks.

`message_outbox`: same claim/lease/retry/dead-letter columns as `cache_invalidation_outbox`, plus `message_id` (stable AMQP messageId across republishes), `routing_key` (exchange fixed in code), `payload jsonb` (object). Pending partial index `(available_at, id)`; the relay orders by the same columns.

Decisions (owner, 2026-11-23): `text` + CHECK instead of ENUM (like `movies_status_valid`); attempts in the DB are authoritative (AMQP headers are lost on republish); no sweeper for expired leases (redelivery after a consumer crash finds `running` with an expired lease and takes it over). `src/test/integration-db.ts` truncates the new tables (the FK would otherwise make `TRUNCATE movies` fail).

Finding (hypothesis, check in P3 with `EXPLAIN`): the existing cache-invalidation worker claims with `ORDER BY id` over the `(available_at, id)` index → likely a Sort on a large backlog.

## P5.3 — outbox relay

| File | Role |
|---|---|
| `src/worker.ts` | Worker process (`npm run worker`): PG → recovering connection (`setup` = open publish channel) → relay loop. Exits 1 without `RABBITMQ_URL` or when the broker is unreachable at start (~15 s). Signal during startup → close PG, exit immediately (nothing in flight; a pending connect would otherwise keep the process alive). Shutdown: relay finishes its batch in parallel with the consumer drain (P5.6), then channels, connection, PG close. |
| `src/messaging/topology.ts` | `EVENTS_EXCHANGE = "movies.events"` (topic, durable). Queues/bindings: P5.4. |
| `src/messaging/publish-channel.ts` | Holds the `ConfirmChannel`. Connection lost → recovery calls `open(newModel)`. Channel-only close (e.g. 404 on a deleted exchange) → reopen on the same connection every 5 s while it is alive (a reopen timer left by the old connection is cleared on `open(newModel)` — amqplib closes channels before the connection's `close`). No channel or connection `blocked` → `current()` is null, relay claims nothing. |
| `src/workers/outbox-relay.ts` | Claim (`SKIP LOCKED`, lease 30 s, `ORDER BY available_at, id`, batch 50) → publish (persistent, `mandatory`, `messageId = message_id`, `type = routing_key`) → confirms with a 10 s batch deadline → `published_at` for acked rows; retry/backoff (1 s doubling, effective cap 256 s: exponent capped at 8, + up to 1 s jitter) or dead-letter after 20 attempts otherwise. |
| `src/workers/outbox-relay-runner.ts` | Poll loop (1 s when idle), channel read per batch. |

### Decisions (owner, 2026-11-23)

- Exchange `movies.events`; one topic exchange for all domain events (future `movie.updated` etc.).
- **`mandatory` + `basic.return` → retry.** Without `mandatory` the broker acks an unroutable message and drops it — the relay would mark it published and the message is gone. RabbitMQ sends `basic.return` before `basic.ack` on the same channel (amqplib processes frames in order), so the confirm callback knows. Consequence until P5.4 binds a queue: every `review.requested` cycles through retries and dead-letters after 20 attempts (1 + 2 + … + 256 s, then 256 s each ≈ 51 min). Alternative rejected for now: alternate exchange → `unroutable` queue.
- Metrics deferred to P5.5 (the worker needs its own `/metrics` port). Until then the batch log line has counts per publish result (`published | returned | publish_failed | timeout`); each failed message logs `publishResult` and the action `result` (`retry_scheduled | dead_lettered | lease_lost`); dead-letters log at `error`. `lease_lost` = the reschedule UPDATE matched no row, so no outcome is claimed.
- Confirm deadline (10 s) < lease (30 s): waiting past the lease would let another relay claim the row while ours is still in flight.

### Failure modes

| Situation | Behaviour |
|---|---|
| Broker down | No channel → nothing claimed, attempts not burned; rows wait in the outbox |
| Connection drops mid-batch | Unconfirmed publishes fail with `channel closed` → retry; some of them may have reached the broker → duplicates with the same `messageId` |
| Confirm after the deadline | Row retried although the broker has it → duplicate |
| Crash / PG down between confirm and `UPDATE` | Row republished after the lease (30 s) → duplicate |
| Lease lost while waiting (shouldn't happen: deadline < lease) | `UPDATE ... AND locked_by = $me` marks / reschedules nothing; `lease_lost` warning; the new owner republishes |
| Write buffer full (`publish()` → false) | Waits for `drain` (bounded by the deadline); rest of the batch → `timeout` |
| Broker alarm (`blocked`) | Relay stops claiming until `unblocked` (attempts not burned). A batch already in flight when the alarm starts times out → retry; its buffered frames are flushed after the alarm → duplicates |
| Late `basic.return` of an earlier (timed-out) publish of the same row during its retry batch | Retry classified `returned` even if routed (returns are matched by the stable `messageId`) → extra retry + duplicate, never a lost message |

All duplicates carry the same AMQP `messageId`; the consumer (P5.4) must be idempotent (job status check).
LAB: no ordering guarantee across retries / parallel relays (fine for one message per job).

### Verification

- Assistant (2026-11-23): `npx tsc -p .` 0; unit 322/322 (`src/config src/infrastructure src/modules src/workers src/utils src/messaging`; new: `outbox-relay.test.ts` 17, `publish-channel.test.ts` 12). Mutation checks, all caught and restored: ignore `basic.return` (2 failed), `mandatory: false` (1), no wait for `drain` (2), no reopen-timer clear in `open()` (1), ignore `blocked` (1), no `closing` check in `open()` (1), no `rowCount` check in reschedule (2).
- Review (`backend-reviewer`, 2026-11-23): fixed — signal during startup left the worker hanging with the relay on a closed pool; stale reopen timer from the old connection blocked the reopen on the new one; `blocked` burned attempts; reschedule logged outcomes on 0 rows. Documented — late `basic.return` (table above). Not covered by tests: `src/worker.ts` startup/shutdown (top-level script; check manually: Ctrl+C while the broker is stopped → exits within ~1 s).
- Owner (2026-11-23, passed; counts not reported): `npm run test:integration` incl. `src/workers/outbox-relay.int.test.ts` (7: mark after ack, unroutable → backoff, dead-letter, two concurrent relays → no message published twice, active/expired lease + `available_at`, order, lease lost → not marked). The concurrency test proves no duplicates, not SKIP LOCKED specifically: plain `FOR UPDATE` would also pass (the lease condition is re-checked after the lock wait).
- Live check (owner): worker start → "Publish channel open", "Worker started"; Ctrl+C → shutdown in ~0.6 s, PG pools closed (2026-11-23).
- Live publish path (owner, 2026-11-25, passed), new movie → `POST /v1/movies/:id/review`:
  - no queue bound → `publishResult=returned`, `lastError="unroutable: no queue bound to movies.events for review.requested"`, `result=retry_scheduled`; `delayMs` 4029 → 8759 → 16789 for attempts 3 → 4 → 5 (observed intervals +≤1 s idle poll); same `messageId` on every attempt;
  - temporary queue bound → next retry `published=1`; message in the queue: `message_id` = outbox `message_id`, `type=review.requested`, `delivery_mode=2`, `content_type=application/json`, payload `{jobId, movieId, movieVersion, schemaVersion: 1}`, exactly one message;
  - outbox row: `attempts=6` (5 returned + 1 success; claim increments), `published_at` set, `locked_by`, `dead_lettered_at`, `last_error` NULL.
- Worker startup with the broker stopped (owner, 2026-11-25, passed): recovery gives up → "Worker failed to start", PG pools closed, exit; broker started during the retries → connects, "Publish channel open", "Worker started"; Ctrl+C while reconnecting → "Worker stopping during startup" `reason=SIGINT`, PG pools closed within 1 ms, exit 0.
  ```
  npm run worker                                # "Publish channel open", "Worker started"
  curl -si -X POST localhost:3000/v1/movies/<id>/review   # 202
  # worker log: "Outbox message not published; retry scheduled", publishResult=returned (no queue yet)
  # temporary queue via the management HTTP API (durable: true — the first try with durable:false
  # failed, error not captured; hypothesis: deprecated transient non-exclusive queues in 4.x):
  curl -sS -u guest:guest -X PUT localhost:15672/api/queues/%2F/tmp-review \
    -H 'content-type: application/json' -d '{"durable":true}'                              # 201
  curl -sS -u guest:guest -X POST localhost:15672/api/bindings/%2F/e/movies.events/q/tmp-review \
    -H 'content-type: application/json' -d '{"routing_key":"review.#"}'                    # 201
  # next retry → "Outbox relay batch done" published=1
  curl -sS -u guest:guest -X POST localhost:15672/api/queues/%2F/tmp-review/get \
    -H 'content-type: application/json' -d '{"count":5,"ackmode":"ack_requeue_true","encoding":"auto"}'
  curl -sS -u guest:guest -X DELETE localhost:15672/api/queues/%2F/tmp-review
  ```
- Not verified: reconnect mid-batch against a real broker (the kill-the-broker exercise is P5.7); exit code of the "startup failed" path not captured (expected 1).

## P5.4 — consumer + topology

| File | Role |
|---|---|
| `src/messaging/topology.ts` | `movies.events` → `reviews.generate` (quorum, `x-delivery-limit` 10, DLX `movies.dlx`) → `reviews.generate.dlq`; retry queues `reviews.generate.retry.{10s,30s,2m,5m}` (quorum, `x-message-ttl`, dead-letter to `""` / `reviews.generate`). All dead-lettering queues: `at-least-once` + `x-overflow: reject-publish`. Changing a queue argument needs the queue deleted first (406 otherwise → endless reconnect). |
| `src/messaging/review-consumer.ts` | Confirm channel: topology, `prefetch(4)`, `consume` with manual ack; each delivery bound to its channel and settled at most once; `publishRetry` = default exchange + `mandatory` + confirm (10 s) + `basic.return` matched by `x-retry-id`. Channel-only close / consumer cancelled → reopen after 5 s (as `PublishChannel`). `start()` (used by the worker's recovery `setup`) never rejects: a failed `open()` closes its half-opened channel and retries on the same connection after 5 s, so a consumer topology error doesn't stop the outbox relay. Handler-threw fallback: pause 5 s → `nack(requeue=true)`. |
| `src/workers/review-handler.ts` | Decision per delivery (table below); settings `REVIEW_CONSUMER_SETTINGS`: max 5 attempts, deadline 90 s, lease 120 s. |
| `src/modules/reviews/review-job-processing.repository.ts` | `claim` (`SELECT … FOR UPDATE OF j` + transition, one transaction), `complete` / `release` / `fail` guarded by `locked_by = $leaseToken AND status = 'running'`. The token is per claim (`<workerId>:<uuid>`, returned by `claim`), not per process: with prefetch 4, two deliveries of one job in one process must not pass each other's guard after a lease takeover. |
| `src/modules/reviews/review-messages.ts` | Zod validation of `review.requested` (queue = trust boundary). |
| `src/modules/reviews/review-generator.ts`, `src/config/review-generator.ts` | **Since 2026-12-13:** `REVIEW_GENERATOR=ollama` (default; `src/modules/reviews/ollama-review-generator.ts`: local `qwen3:8b`, same prompt/temperature/output bound as Gemini, think off, `num_ctx` 8192 = agent's to avoid runner reloads, one call per attempt — retries via the TTL queues, model 404 = permanent, `REVIEW_OLLAMA_TIMEOUT_MS` 60 s ≤ 85 s < 90 s handler deadline; live-checked by the owner) \| `gemini` (was `stub`: real review service, Gemini stub) \| `fake` (LAB, dev-only, refused with `NODE_ENV=production`): `REVIEW_FAKE_LATENCY_MS` (2000), `REVIEW_FAKE_FAILURE_RATE` (0..1, retryable 503). |
| `src/worker.ts` | recovery `setup` = publish channel (`open`, may fail the setup) + review consumer (`start`, never fails it); shutdown drains the consumer (P5.6). |

### Decision per delivery (DB first, then broker)

| Job state at claim | DB | Broker |
|---|---|---|
| invalid message | — | nack(false) → DLQ |
| missing (movie deleted → cascade) | — | ack |
| succeeded / failed / superseded | — | ack (duplicate) |
| running, live lease | — | retry copy 30s → ack |
| movie version changed | superseded | ack (no generation) |
| attempts ≥ 5 | failed | nack(false) → DLQ |
| queued / running with expired lease | running, attempts+1, lease 120 s | generate ↓ |
| → success | succeeded (guarded) | ack |
| → transient error (retryable, unknown, deadline) | queued (guarded) | retry copy by attempt (10s/30s/2m/5m) → ack; last attempt → failed + DLQ |
| → permanent error (`RagInputError`, non-retryable) | failed (guarded) | nack(false) → DLQ |
| guarded UPDATE matched 0 rows | — | ack (`lease_lost`: new owner decides) |
| PostgreSQL error | — | retry copy 10s (no attempt counted) → ack |
| retry copy not confirmed / returned | — | pause 5 s → nack(true) (NOT counted by delivery-limit, see below) |

### Failure modes

| Situation | Behaviour |
|---|---|
| Crash after claim, before outcome | Message redelivered; job `running` with lease → `lease_busy` → retry 30s until the lease expires → taken over (attempt counted; billable duplicate if generation had finished) |
| Crash after retry copy confirmed, before ack | Original redelivered + copy → two deliveries; the second sees the job state (duplicate / lease_busy) |
| Consumer crash loop on one message | Broker dead-letters after `x-delivery-limit` 10; DB `attempts` also stop it at 5 (claim counts) |
| Retry publish keeps failing (retry queue deleted, alarm) | `nack(requeue=true)` after a 5 s pause. Transient path: bounded by DB attempts (each redelivery claims again). `lease_busy`: cycles every ~5 s until the lease expires. PostgreSQL AND publish down: cycles every ~5 s until one recovers (LAB: rate-limited, not bounded) |
| Slow generation > lease | Another consumer takes over; first one's `complete` → `lease_lost`, result discarded |
| Movie PATCHed after claim | Review for the job's version is stored (job is version-specific) |
| Retry queue deleted at runtime | `basic.return` → requeue; on reconnect/reopen the topology is re-declared |
| Message lost anyway (e.g. queue deleted with messages) | Re-enqueued by the P5.4b reconciliation after 15 min without a state change (failed after 3 re-enqueues) |
| Message dead-lettered while its job is not terminal (delivery-limit after repeated crashes before ack; or the P5.3 relay dead-lettering the outbox row in PG — that one never reaches the broker DLQ) | Job stays `queued`/`running` forever; `POST` returns the stuck job and the partial unique index blocks a new one until the movie is PATCHed. LAB (owner, 2026-11-27: option c): no DLQ consumer; detection = DLQ > 0 alert (P5.5), recovery = manual SQL below; since 2026-12-13 automatic: P5.4b reconciliation (section below). Rejected: a DLQ consumer marking the job `failed` (race with a legit copy waiting in a retry queue → false `failed`), also with a requeue counter (counter header lost through `publishRetry`; each round can crash the worker up to 10 times; doesn't cover the relay path) |

Manual recovery for finding 1 (owner; makes the job terminal so a new `POST` creates a fresh job):

```sql
-- stale non-terminal jobs (nothing legitimately waits longer than ~8 min of retry tiers)
SELECT id, movie_id, status, attempts, locked_until, created_at, last_error FROM review_jobs
WHERE status IN ('queued', 'running') AND created_at < now() - interval '30 minutes';
-- per job, after checking reviews.generate.dlq / the retry queues hold nothing for it
UPDATE review_jobs
SET status = 'failed', finished_at = now(), locked_by = NULL, locked_until = NULL,
    last_error = 'manual: message dead-lettered, job never finished'
WHERE id = '<jobId>'
  AND (status = 'queued' OR (status = 'running' AND locked_until < now()));
```
| Double retry layers | `generateWithRetries` retries up to 3× in-process → worst case 5 × 3 = 15 billable calls per job; decide before enabling real Gemini (stub today) |

### Broker semantics observed (local RabbitMQ 4.x, 2026-11-25, `review-topology.int.test.ts`)

- `x-delivery-limit` counts **failed deliveries only**: a message taken unacked and returned by a closed channel (consumer crash) is dead-lettered with `x-death` reason `delivery_limit` after the limit.
- An explicit `nack(requeue=true)` is **not** a failed delivery: 13 requeues in a row → no `x-delivery-count` header, never dead-lettered. First version of the test assumed otherwise and failed; the handler's requeue fallback got a 5 s pause because of this.
- `nack(requeue=false)` → DLQ with reason `rejected`; retry queue TTL → back to the work queue with reason `expired` (~10 s for the first tier).
- A non-durable, non-exclusive queue could not be declared via the management API (P5.3 live check); cause not captured.

### Verification

- Assistant (2026-11-25): `npx tsc -p .` 0; unit 384/384 (`src/config src/infrastructure src/modules src/workers src/utils src/messaging`; new: `review-handler.test.ts` 24, `review-consumer.test.ts` 16, `topology.test.ts` 9, `config/review-generator.test.ts` 8, `reviews/review-generator.test.ts` 5). Mutation checks, all caught and restored: ack before the retry publish (8 failed), every error transient (3), no settle-once guard (1), ignore `basic.return` on retry (1), retry tier off by one (4), `lease_lost` treated as success (1), no pause before the requeue fallback (1).
- Owner (2026-11-25, passed): `npm run test:integration` incl. `review-job-processing.repository.int.test.ts` (16: claim states, takeover, concurrent claims, guarded outcomes) and `review-topology.int.test.ts` (6, broker in vhost `movies_test`: arguments accepted, routing, reject → DLQ, consumer crash past the delivery limit → DLQ, TTL → back to the work queue, ReviewConsumer + confirmed retry publish).
- Assistant (2026-11-27, review fixes): `npx tsc -p .` 0; unit 388/388 (`npx vitest run --exclude 'src/routes/**'`; `src/routes` needs local port binding → owner). New: handler — `release`/`fail` throwing after generation → `infrastructure_retry` (2); consumer — handler-threw requeue only after the pause (rewritten), `start()` survives topology / consume failure and retries once (2). Mutation checks, all caught and restored: no `await` on `handleGenerationError` (2 failed), `workerId` instead of the lease token in `complete` (1), no pause in the handler-threw fallback (1), `start()` rethrows (2), half-opened channel not closed (1).
- Owner (2026-11-27, passed): `npm run test:integration` after the review fixes, incl. the new int tests below. `FOR UPDATE` mutation check not reported.
- New int tests: deterministic concurrent claim (transaction A holds the row lock until `pg_stat_activity` shows B waiting → B `lease_busy`, attempts 1); same worker claims one job twice after lease expiry → different tokens, stale `complete` → false. Mutation check for the owner: remove `FOR UPDATE OF j` in `claim` → the concurrent-claim test must fail (B `claimed`, attempts 2).
- Not verified: the requeue pause against a real broker (unit-tested + mutation check only); `src/worker.ts` wiring (no automated test).
- Not run (owner skipped 2026-11-27): live run, then re-queue the outbox rows dead-lettered during P5.3 (no queue was bound then):
  ```
  npm run worker            # "Review consumer started", "Worker started" reviewGenerator=stub
  # POST /v1/movies/<id>/review → GET /v1/review-jobs/<jobId>: succeeded, model "stub"
  REVIEW_GENERATOR=fake REVIEW_FAKE_FAILURE_RATE=1 REVIEW_FAKE_LATENCY_MS=200 npm run worker
  # POST review → logs retry_scheduled via retry.10s/30s/2m/5m, then exhausted (~8 min);
  # job failed, message in reviews.generate.dlq
  # stop worker → POST review → PATCH the movie → start worker → result=superseded
  ```
  ```sql
  SELECT id, attempts, dead_lettered_at FROM message_outbox
  WHERE routing_key = 'review.requested' AND dead_lettered_at IS NOT NULL AND published_at IS NULL;
  UPDATE message_outbox SET dead_lettered_at = NULL, attempts = 0, available_at = now(), last_error = NULL
  WHERE routing_key = 'review.requested' AND dead_lettered_at IS NOT NULL AND published_at IS NULL;
  ```

### Review (`backend-reviewer`, 2026-11-25) — resolved 2026-11-27

Owner decision (2026-11-27): fix 2–6 in P5.4; finding 1 → option (c) (documented LAB limitation + manual recovery, see Failure modes; DLQ > 0 alert in P5.5), reconciliation (b) as a separate step P5.4b (plan first, not approved). Fixes: 2 → `ReviewConsumer.start()`; 3 → pause in the handler-threw fallback; 4 → per-claim lease token; 5 → deterministic int test; 6 → unit tests (details in Verification).

No blockers (ack/nack order, settle-once per channel, all UPDATEs vs the CHECK constraints and the partial unique index, reopen/recovery and `basic.return` matching checked). Findings:

1. **Dead-lettered message ⇒ job `queued` forever.** Paths: delivery-limit after repeated crashes/restarts with the message in flight (channel close counts), or the P5.3 relay dead-lettering an outbox row. `POST` then returns the stuck job and the partial unique index blocks a new one until the movie is PATCHed. Options: (a) DLQ consumer marks `queued` → `failed` — race: a duplicate can be dead-lettered while the legit copy waits in a retry queue → false `failed` (recoverable by a new POST); (b) reconciliation re-enqueueing `queued` jobs older than N min (classic fix, also covers P5.3); (c) document + DLQ > 0 alert (P5.5). Assistant recommends (c) now + (b) as a separate step.
2. Consumer topology failure in the recovery `setup` (`src/worker.ts`) rejects the whole setup → recovery closes the model → the outbox relay stops too (startup: exit; later: endless reconnect). Fix: catch `reviewConsumer.open` errors in `setup`, log, reopen only the consumer.
3. `review-consumer.ts` handler-throws fallback requeues without the pause → hot loop if it ever fires. Fix: same `requeueDelayMs`.
4. Lease guard is per process (`workerId`), not per claim: two deliveries of one job in one process (prefetch 4) pass each other's `locked_by` guard after a lease expiry → extra billable generation. Fix: per-claim token in `locked_by`, returned by `claim`, passed to `complete`/`release`/`fail`.
5. Concurrent-claim int test isn't deterministic (passes without `FOR UPDATE` if the first transaction commits first). Fix: hold transaction A open on a separate client, assert B waits, commit, assert `lease_busy`; mutation-check by removing `FOR UPDATE`.
6. No unit test for `release`/`fail` throwing after generation (a missing `await` in `return await handleGenerationError` would escape to the fallback unnoticed).

Not verified by the reviewer: `at-least-once` + `x-dead-letter-exchange: ""` on other 4.x versions; duplicates of retry copies under a broker alarm.

## P5.5 — metrics, alerts, dashboard

Plan approved by the owner 2026-11-27 (all points): 5.5a worker `/metrics` → 5.5b app metrics → commit → owner checks the per-queue broker series with `curl` → 5.5c scrape jobs → 5.5d alerts + promtool tests → 5.5e dashboard → 5.5f drills. Decisions: `WORKER_METRICS_PORT` (default 3002); `SERVICE_NAME=movies-api|movies-worker` (enum, default `movies-api`; `npm run worker` sets `movies-worker`) for logs and the metrics `service` label; one shared `metricsRegistry` (the worker also exposes API series at 0 — existing outbox alerts get `job="movies-api"` in 5.5d).

### 5.5a–b (implemented 2026-11-27)

| File | Role |
|---|---|
| `src/infrastructure/metrics-server.ts` | `node:http`, `GET /metrics` only (404 otherwise, 500 if collecting fails); `close()` also closes idle keep-alive scrape connections. LAB: no auth, all interfaces. |
| `src/worker.ts` | `setDefaultLabels({ service })` from `SERVICE_NAME` (warns if not `movies-worker`); metrics server starts **first** (so `up` = process alive while waiting for PG/broker; a taken port → exit 1) and closes **last**. |
| `src/config/env.ts`, `src/infrastructure/logger.ts`, `package.json` | `SERVICE_NAME`, `WORKER_METRICS_PORT`; logger `service` from config; `worker` script sets `SERVICE_NAME=movies-worker` (`--env-file` doesn't override it). |
| `src/infrastructure/metrics.ts` | New series, all labelled ones pre-created at 0 (below). |

| Metric | Type | Labels / meaning |
|---|---|---|
| `message_outbox_publish_total` | counter | `result`: `published \| returned \| publish_failed \| timeout` (broker answer per claimed row) |
| `message_outbox_events_total` | counter | `result`: `published` (confirmed and marked) `\| retry_scheduled \| dead_lettered \| lease_lost \| db_error` |
| `message_outbox_pending_messages`, `message_outbox_oldest_pending_age_seconds`, `message_outbox_dead_lettered_messages`, `message_outbox_backlog_last_refresh_timestamp_seconds` | gauges | sampled every 10 s by the relay loop (also while the broker is down), one query; dead-lettered = state that survives restarts (finding 1, relay path). LAB: sequential scan of `message_outbox` (published rows never deleted), not measured |
| `review_deliveries_total` | counter | `outcome`: the 12 `ReviewOutcome` values + `handler_threw` (consumer bug path) |
| `review_generation_duration_seconds` | histogram | `outcome`: `ok \| error`; generator call incl. in-process retries, buckets to 90 s (covers the fake generator, which bypasses `rag_stage_duration_seconds`) |

Verification (assistant, 2026-11-27): `npx tsc -p .` 0; unit 403/403 (excluding `src/routes` and `metrics-server.test.ts`, both need local port binding). Mutation checks, all caught and restored: unmarked confirmed rows not counted as `lease_lost` (1), handler outcome not counted (4), generation error observed as `ok` (1), backlog refresh not throttled (1), `handler_threw` not counted (1), event series not pre-created (1; first version of that test passed because earlier tests had created the series → now checks a fresh module), `db_error` not counted (1).
Owner (2026-11-27, passed): `metrics-server.test.ts` + `src/routes`; live `npm run worker` → `localhost:3002/metrics` shows all new series pre-created at 0 with `service="movies-worker"`, backlog refresh timestamp set. Broker `/metrics/detailed` (`queue_coarse_metrics`) confirmed: `rabbitmq_detailed_queue_messages{,_ready,_unacked}{vhost="/",queue=…}` for all 6 review queues; aggregated `/metrics` has `rabbitmq_global_messages_dead_lettered_{maxlen,rejected}_total{queue_type,dead_letter_strategy}`. Not yet seen (output cut by `head`): `rabbitmq_detailed_queue_consumers`, `rabbitmq_global_messages_{redelivered,confirmed,received}_total`.
Commands used:
```
curl -s 'localhost:15692/metrics/detailed?vhost=/&family=queue_coarse_metrics&family=queue_consumer_count' | grep -E 'reviews\.generate' | head -20
curl -s localhost:15692/metrics | grep -E '^rabbitmq_global_messages_(redelivered|dead_lettered|confirmed|received)' | head
```

### 5.5c–e (implemented 2026-11-27)

- Scrape jobs (`observability/prometheus/prometheus.yml`): `movies-worker` (`host.docker.internal:3002`), `rabbitmq-detailed` (`/metrics/detailed`, `vhost=/`, families `queue_coarse_metrics` + `queue_consumer_count` only — `/metrics/per-object` would export every metric per object).
- Alerts, group `messaging` (`rules/movies.rules.yml`; runbooks `docs/progress/observability.md`):

  | Alert | Expr (short) | For | Severity |
  |---|---|---|---|
  | `WorkerDown` | `up{job="movies-worker"} == 0` | 1m | critical |
  | `RabbitMqDown` | `up{job=~"rabbitmq\|rabbitmq-detailed"} == 0` | 1m | critical |
  | `ReviewConsumersMissing` | consumers on `reviews.generate` == 0, or the series absent while `rabbitmq-detailed` is up | 2m | critical |
  | `ReviewDeadLetterQueueNotEmpty` | messages in `reviews.generate.dlq` > 0 (state: fires until purged) | — | warning |
  | `ReviewQueueBacklog` | ready in `reviews.generate` > 50 (guess) | 10m | warning |
  | `MessageOutboxBacklogTooOld` | oldest pending > 120 s | 2m | critical |
  | `MessageOutboxBacklogStale` | refresh timestamp older than 60 s | 2m | warning |
  | `MessageOutboxDeadLetters` | dead-lettered rows gauge > 0 | — | warning |

  Existing `outbox` alerts now filter `job="movies-api"` (the worker exposes those series at 0; without the filter `OutboxBacklogStale` would fire from the worker's 0 timestamp whenever the API is gone — regression test added); message_outbox alerts filter `job="movies-worker"` symmetrically.
- Dashboard `observability/grafana/dashboards/movies-worker.json` ("Movies Worker (P5)", 18 panels): health stats (worker up, consumers, DLQ, relay dead letters), ready/unacked per review queue, deliveries by outcome, generation p50/p95, relay publish results / recorded outcomes / backlog, broker dead-letter rates by reason and redeliveries.

Verification (assistant, 2026-11-27): `promtool check config` OK; `promtool check rules` 19 + 17 rules; `promtool test rules tests/*.test.yml` green (14 new test cases). Rule mutations, all caught and restored: no `job` filter on `OutboxBacklogStale` / `MessageOutboxBacklogStale`, no `up == 1` guard in `ReviewConsumersMissing`, no `absent()` branch, DLQ alert matching every queue. Not caught by design: no `job` filter on `MessageOutboxBacklogTooOld` (a `max()` over the other job's 0 changes nothing). Dashboard: all 18 PromQL expressions parse (`promtool check rules` on a scratch file); not rendered in Grafana.
Owner (2026-11-27): Prometheus picked up the new targets; `rabbitmq_detailed_queue_consumers{vhost="/",queue="reviews.generate"} 1` with the worker running (all 6 review queues listed). Still unverified: `rabbitmq_global_messages_redelivered_total`, `rabbitmq_global_messages_dead_lettered_{delivery_limit,expired}_total` (dashboard only); dashboard not yet looked at in Grafana; no alert fired live yet. 5.5f drills skipped by the owner 2026-11-27 (stays unverified; drill steps: `docs/session-log.md` history / P5.7 exercises cover the DLQ case).

## P5.6 — graceful shutdown

Plan approved by the owner 2026-11-27: drain timeout a constant (25 s, not env); an attempt aborted by shutdown is refunded; message after the abort → `nack(requeue=true)`; one commit.

Before: `reviewConsumer.close()` closed the channel at once — in-flight generations were not awaited, their jobs stayed `running` under a 120 s lease, the redelivery went `lease_busy` → retry queues until the lease expired, then the takeover spent another attempt (and paid for the generation twice). The 15 s force-exit was shorter than the 90 s generation deadline anyway.

Shutdown sequence (`src/worker.ts`):
1. `ReviewConsumer.drain()` and `stopOutboxRelay()` in parallel (independent channels).
   - `basic.cancel(consumerTag)`: no new deliveries; the channel stays open, because delivery tags are per channel and in-flight handlers still ack / publish retry copies on it. No reopen from here on.
   - Wait until `inFlight` = 0, up to `drainTimeoutMs` (25 s, `REVIEW_CONSUMER_SETTINGS`).
   - Timeout → `abortInFlight()` = the worker's shutdown `AbortController.abort()`; the handler combines it with the generation deadline (`AbortSignal.any`). A generation that fails after the abort → `releaseForShutdown` (job `queued`, lease cleared, `attempts - 1`, `last_error` kept) → `requeue()` → outcome `shutdown_released`. Wait `drainAbortGraceMs` (5 s), then close the channel; anything still unsettled is redelivered by the broker.
2. Publish channel → connection → PG → `/metrics` (last). Force exit after drain + grace + 10 s = 40 s.

| Case | Result |
|---|---|
| Generation finishes within 25 s | acked normally (`succeeded` / retry copy), no redelivery |
| Generation still running at 25 s | aborted → `shutdown_released`, attempt refunded, requeued at once (another worker or the next start) |
| Generation succeeds although the abort fired | stored normally (`succeeded`) |
| `releaseForShutdown` finds the lease lost | ack, `lease_lost` |
| PostgreSQL down at the release | `infrastructure_retry` (retry copy); the job stays `running` → lease takeover later, attempt spent |
| Broker gone during the drain | acks fail (logged), broker redelivers; handlers idempotent |
| SIGKILL / force exit / second Ctrl+C ignored | old behavior: lease expiry → takeover, attempt spent |

LAB simplifications: any generator error after the abort counts as the abort (a real failure racing it is refunded too); the refund is unconditional, so a job aborted by shutdowns forever never exhausts; the abort still wastes the billable call already in progress (only a drain timeout > 90 s would avoid it, at the cost of slow deploys); the in-process 3× generator retries inside one attempt are not interrupted except through the signal.

Verification (assistant, 2026-11-27): `npx tsc -p .` 0; unit 418/418 (excl. `src/routes`, `metrics-server.test.ts`): +8 consumer drain tests (cancel before close, waits for in-flight on the open channel, timeout → abort once → grace → close, close despite a hung handler, idempotent, no reopen when the channel closes mid-drain, cancel failure, never opened), +7 handler tests (signal combined, release + requeue + no retry copy, last attempt, success despite abort, no-abort error stays a retry, lease lost, PG down). Mutation checks, all caught and restored: no cancel, no wait, no abort, idle waiters not notified, no grace, signal not combined, no shutdown branch, ack instead of requeue, drain not idempotent. Not covered by tests: `src/worker.ts` wiring (order, `Promise.all`, force-exit timer).
Owner (2026-11-27): `npm run test:integration` green (incl. 2 new `releaseForShutdown` tests). Live exercise below not run yet (unverified).

Live exercise (owner):
```
# A: finishes within the drain
REVIEW_GENERATOR=fake REVIEW_FAKE_LATENCY_MS=10000 npm run worker
#    POST /v1/movies/<id>/review, then within ~5 s Ctrl+C
#    expected: "Review consumer draining" inFlight 1 → "Review generated" → "Review consumer drained" aborted false; job succeeded
# B: aborted by the drain timeout
REVIEW_GENERATOR=fake REVIEW_FAKE_LATENCY_MS=60000 npm run worker
#    POST for another movie, Ctrl+C after ~3 s
#    expected after ~25 s: "drain timed out" → result shutdown_released → "drained" aborted true; job queued, attempts 0
#    restart (stub): job succeeded with attempts 1
```

## P5.4b — reconciliation of stuck review jobs (2026-12-13)

Owner-approved (plan + migration + parameters). Fixes review finding 1 (job stuck `queued`/`running` after its message was lost).

- **Migration** `1797171495622_review_jobs_reconciliation.sql` (expand only): `state_changed_at` (fast default `now()`), `reconcile_count` (+ CHECK ≥ 0), partial index `(state_changed_at) WHERE status IN ('queued','running')`. Every transition in `review-job-processing.repository.ts` sets `state_changed_at = now()` (claim, release, releaseForShutdown, complete, fail, superseded, exhausted).
- **Reconciler** `src/workers/review-reconciliation.ts`, in the worker's retention loop (every 10 min, after idempotency cleanup). Stuck = `queued`, or `running` with an expired lease, and no state change for 15 min (> retry tier 5 min + deadline 90 s + lease 120 s). Per batch of 100, one transaction, `FOR UPDATE SKIP LOCKED`: `reconcile_count < 3` → back to `queued` + new `review.requested` in `message_outbox` (shared `insertReviewRequested`, same as the API); `≥ 3` → `failed` (`last_error = 'reconciliation: no delivery after 3 re-enqueues'`), a new POST may create a new job. `attempts` untouched (generations stay bounded by `maxAttempts`).
- **Why a duplicate is safe:** the claim locks the job row; a second copy finds `lease_busy` or a terminal job — no second generation.
- **Metrics:** `review_reconciliation_total{action=requeued|failed}`, `review_reconciliation_runs_total{outcome}` (pre-created at 0). Job ids at `warn` in the logs ("Stuck review jobs reconciled"). Alert `ReviewJobsReconciled` (per `action`, 1h window, warning; promtool-tested; runbook in `observability.md`).
- **Failure modes / LAB:** time heuristic — a broker backlog longer than 15 min (review prefetch 1 on Ollama: 50 reviews ≈ 17 min) gets duplicate messages and, after ≥ 45 min, a false `failed` (no extra generation). Detection latency ≤ 15 min + 10 min loop. Re-enqueued messages carry no trace context. After the migration every existing non-terminal job has `state_changed_at` = migration time, so jobs stuck from before are re-enqueued ~15 min after the first worker start with this code (real Ollama generations).
- **Verification:** `npx tsc -p .`, unit `review-reconciliation.test.ts` (assistant). Not run: `review-reconciliation.int.test.ts` (8 cases: stuck queued / running-expired re-enqueued with the payload, fresh / live-lease / terminal untouched, limit → failed, no repeat before the threshold, batches, SKIP LOCKED, claim/release refresh `state_changed_at`) and the other review int tests after the migration — owner, `npm run migrate:up` on `movies_test` happens in globalSetup.

## Review prefetch per generator (2026-12-13)

Owner-approved. `REVIEW_PREFETCH` (`src/workers/review-handler.ts`): `ollama` 1, `gemini`/`fake` 4; logged as `reviewPrefetch` in "Worker started". Reason: with reviews on local `qwen3:8b` (`de1e256`), prefetch 4 put up to 4 generations into Ollama's FIFO queue, in front of the agent and query embeddings on the same GPU; Ollama has no priorities, so the backlog belongs in RabbitMQ. Cost: one review at a time per worker process (throughput ≈ ÷4 if Ollama served them in parallel at all). LAB: per process — host + kind worker together = 2 (see `docs/running.md`, one-worker rule). The P5 text below (prefetch 4) describes the gemini/fake path. Not verified live (a review run with `reviewPrefetch: 1` in the log, `rabbitmq` unacked ≤ 1 on `reviews.generate`).

## Live review text (2026-12-13)

Plan approved by the owner 2026-12-13 (option A: Redis Streams; viewer+; path `/v1/review-events/:id`). Step 1 = API + worker (`ddd544f`); step 2 = edge + UI: HTTPRoute rule `events` (rule/4, PathPrefix `/v1/review-events`, GET, 160 s, no retries, mirrored in `canary-header`; drill `p10-6-c` patches rules 0/2/3/4), worker NetworkPolicy egress 6379, UI panel (`docs/progress/ui.md` → Review; HttpClient + `SseParser` instead of `EventSource`: interceptor/401 handling and `HttpTestingController` tests, reconnect with `Last-Event-ID` done by hand).

- **Flow:** the generator calls `onDelta(text)` (`ReviewGenerationInput`, `review-generator.ts`; Ollama via `onContentDelta`, fake in word pieces, Gemini stub never) → the review handler opens one `ReviewStreamWriter` per claimed attempt (`src/modules/reviews/review-stream.ts`) → Redis Stream `reviews:stream:{jobId}` (`attempt` / `delta` / `end` entries) → `GET /v1/review-events/:id` (`review-events.ts` + `review-events.controller.ts`) replays and tails it as SSE: `attempt`, `delta` (with the stream id as SSE `id`), `done` (job from PostgreSQL), `error` (`REVIEW_JOB_NOT_FOUND`).
- **PostgreSQL decides, Redis only previews:** `done` always comes from `review_jobs`; the endpoint checks the row on every `end` entry and at least every 5 s, so a lost `end` (Redis down) delays `done` by ≤ 5 s. `end` is written after the job row update, in a `finally` (every outcome after a claim, incl. retries and infrastructure failures).
- **Writes are best-effort:** batched (100 ms / 64 chars), chained in order, each bounded by the 100 ms command timeout (`rejectInFlight`), skipped while disconnected, never fail a generation; one warn per attempt. Worker has its own Redis client (not `RedisService`: no list-version bump), connect not awaited — the worker starts without Redis.
- **Bounded for `noeviction`:** every append is `MULTI XADD … MAXLEN ~ 2000` + `EXPIRE 3600`. A stream ≈ 70 entries per attempt.
- **Reads:** `XRANGE` with exclusive start `(id` (Redis ≥ 6.2) every 300 ms per open stream, no `BLOCK` (it would hold the shared client's connection and hit its 100 ms timeout). `Last-Event-ID` (validated `\d+-\d+`) resumes after it. Per-process cap 50 streams → 503 `REVIEW_STREAM_BUSY` + `Retry-After: 5`; each connection closed by the server at 150 s (EventSource reconnects), `: ping` every 15 s, `retry: 3000`. LAB: production with many viewers would multiplex through one blocking `XREAD` connection or pub/sub.
- **Auth:** viewer+ via `protect("viewer")`; GET is safe, so no Origin check; jobs are not per-user (same as `GET /v1/review-jobs/:id`, which stays public).
- **Metrics:** worker `review_stream_publish_total{outcome=ok|error|skipped}`; API `review_stream_sessions_total{outcome=done|not_found|cap|client_closed|shutdown|busy}`, `review_stream_connections`, `review_stream_read_errors_total`.
- **Failure modes:** worker crash mid-attempt → the stream stops, the next attempt sends `attempt n+1` (client resets the draft); lease takeover → two attempts may interleave, the client keeps the highest attempt; Redis down → no draft, `done` still arrives; Redis full (`noeviction`) → appends fail (counted), same degradation; a stream counts as one long 200 in `http_requests_total` (LAB, like Ask streaming); draft text is untrusted model output (never logged, rendered as text only).
- **Verification (assistant):** `npx tsc -p .`; unit tests `review-stream.test.ts`, `review-events.test.ts`, handler/generator/metrics additions; step 2: `ng test` 122/122, `ng lint`, prettier, `kubectl kustomize deploy/k8s/{gateway,app}` render (kubeconform cannot fetch schemas in the sandbox). **Owner (2026-12-13):** route tests `src/routes/review-events.test.ts` + `route-protection.test.ts` passed; integration `review-stream.int.test.ts` passed. **Owner (2026-12-13, kind, image `movies:live-review.1`):** stream works through Envoy (`curl -N` `attempt` → `delta` → `done`). Gateway apply (new cluster `rule/4`) under `npm run k6:rollout`: 18001/18001 `status 200`, 0 failed (`docs/perf/runs/2026-12-13T11-55-54-698Z-rollout.json`). **Not reported:** UI draft in the browser, worker logs free of Redis errors.

## Setup (owner, Homebrew)

```
brew install rabbitmq                        # if not installed
brew services start rabbitmq
rabbitmqctl version                          # quorum queues: >= 3.8 (4.x expected)
rabbitmq-plugins list | grep -E 'prometheus|management'
rabbitmq-plugins enable rabbitmq_prometheus rabbitmq_management   # if not [E*]
curl -s localhost:15692/metrics | head -3    # metrics endpoint
```
`.env`: `RABBITMQ_URL=amqp://localhost:5672` (default `guest` user — allowed only from localhost, fine for the lab). `.env.example`: add the variable name (`RABBITMQ_URL=`) — the assistant cannot read or edit `.env*` files.

Live check:
```
node --env-file-if-exists=.env scripts/rabbitmq-ping.ts
# expected: "connected: RabbitMQ <version>", "channel opened and closed", "connection closed"
brew services stop rabbitmq && node --env-file-if-exists=.env scripts/rabbitmq-ping.ts
# expected: 5 "reconnect scheduled" log lines with growing delayMs, then exit 1 (~15 s)
brew services start rabbitmq
```
Prometheus: reload the config (`docker compose -f observability/compose.yml --env-file observability/.env restart prometheus`), then Status → Targets → `rabbitmq` UP.

Cluster (2–3 nodes, later, before the quorum exercises in P5.7): 2 nodes are worse than 1 for quorum queues (a majority of 2 is 2 — losing either node stops writes); use 3.
