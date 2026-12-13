# Current phase: none selected

_Read at session start. P10.7 app-level write idempotency closed with open items 2026-12-13 (owner; `phases.md` → Phase 10 → P10.7, `docs/progress/kubernetes.md` → P10.7). P13 Angular UI closed with open items 2026-12-12 (`phases.md` → Phase 13, `docs/progress/ui.md`)._

Owner order (2026-12-12): P12 Auth → P13 Angular UI → **selected open items** (done: P10.7) → all live drills at the very end.

**Next task (owner to choose):** one of the remaining selected open items — P8 adversarial re-run (`phases.md` → Phase 8), P9 HPA timeline (Phase 9), P11 destroy runbook (Phase 11; trivy gate built 2026-12-13 — owner: push and read the first `image` job run, then fill `.trivyignore` only from real findings) — see the open side tasks below.

## Open side tasks from 2026-12-13 (details in the linked homes)

- **Reviews on local Ollama** (`de1e256`) → `docs/progress/messaging.md`. Open: prefetch 4 → up to 4 queued Ollama calls sharing the GPU with the agent; kind worker needs a new image.
- **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`) → `docs/progress/agent.md` → "Ask streaming". Open: Envoy route change **not applied** (owner: `kubectl apply -k deploy/k8s/gateway` under `npm run k6:rollout`); buffering through Envoy unverified; route tests (`src/routes/agent.test.ts`, `route-protection.test.ts`) **not reported**.
- **Live review text** (approved 2026-12-13: option A Redis Streams, viewer+, `GET /v1/review-events/:id`) → `docs/progress/messaging.md` → "Live review text". Step 1 (`ddd544f`, route + integration tests passed, owner) and step 2 (Envoy rule `events`, worker egress 6379, UI draft) done. Stream verified in kind through Envoy by the owner (2026-12-13; API tag `live-review.1` — the first `deploy.sh` changed nothing because `newTag` was still `p13.8`). Gateway apply under `k6:rollout`: 0 failed of 18001. **Not reported:** UI draft in the browser.

Done the same day (no open items here): UI Ask screen `/ask` (`102484c`), agent thinking switch (`3fe3e4f`), run guide `docs/running.md` (`e26adda`).
