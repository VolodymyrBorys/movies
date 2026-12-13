# Current phase: none selected

_Read at session start. P10.7 app-level write idempotency closed with open items 2026-12-13 (owner; `phases.md` → Phase 10 → P10.7, `docs/progress/kubernetes.md` → P10.7). P13 Angular UI closed with open items 2026-12-12 (`phases.md` → Phase 13, `docs/progress/ui.md`)._

Owner order (2026-12-12): P12 Auth → P13 Angular UI → **selected open items** (done: P10.7) → all live drills at the very end.

**Next task (owner to choose):** one of the remaining selected open items — P8 adversarial re-run (`phases.md` → Phase 8), P9 HPA timeline (Phase 9), P11 destroy runbook (Phase 11; trivy gate built 2026-12-13 — owner: push and read the first `image` job run, then fill `.trivyignore` only from real findings) — or step 2 of live review text below.

## Open side tasks from 2026-12-13 (details in the linked homes)

- **Reviews on local Ollama** (`de1e256`) → `docs/progress/messaging.md`. Open: prefetch 4 → up to 4 queued Ollama calls sharing the GPU with the agent; kind worker needs a new image.
- **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`) → `docs/progress/agent.md` → "Ask streaming". Open: Envoy route change **not applied** (owner: `kubectl apply -k deploy/k8s/gateway` under `npm run k6:rollout`); buffering through Envoy unverified; route tests (`src/routes/agent.test.ts`, `route-protection.test.ts`) **not reported**.
- **Live review text** (approved 2026-12-13: option A Redis Streams, viewer+, `GET /v1/review-events/:id`) → `docs/progress/messaging.md` → "Live review text". Step 1 (API + worker + tests) done; owner to run `npx vitest run src/routes/review-events.test.ts src/routes/route-protection.test.ts` and `npm run test:integration -- src/modules/reviews/review-stream.int.test.ts`. **Step 2 open:** Envoy rule `/v1/review-events` (160 s, no retries, `canary-header` mirror), worker NetworkPolicy egress 6379 (until then the kind worker logs Redis connect errors and streams nothing), UI `EventSource` in `review-panel`.

Done the same day (no open items here): UI Ask screen `/ask` (`102484c`), agent thinking switch (`3fe3e4f`), run guide `docs/running.md` (`e26adda`).
