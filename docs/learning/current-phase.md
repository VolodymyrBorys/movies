# Current phase: none — next phase not chosen yet

_Read at session start. Active phase only; when a phase is finished, move its section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P7 (RAG in production, closed with open items 2026-12-03): `docs/learning/phases.md` → Phase 7 (list "Open at closure"), `docs/progress/rag.md`._

## Status (2026-12-03)

P7 closed by the owner with open items (drills, exercises, contention re-run). No phase is active until the owner picks the next one.

Candidates (plans in `docs/learning/phases.md`; dependency graph in `docs/learning-roadmap.md`):

- **P8 Agents / MCP / evals** — next in the AI track (P7 done, P6 done with open items). Conflict to resolve at phase start: the P8 scope is built on Gemini function calling, but there are **no live Gemini runs** (owner, 2026-11-22). Needs a decision on the model (local model via Ollama with tool calling, recorded fixtures only, or an exception for live runs) before planning.
- Backend track: P3 PostgreSQL internals (block C done), P4 Redis, P2 load tests (P2.2+ deferred).
- Platform track: P9 Containers and Kubernetes (needs P0 health endpoints ✅, P1 metrics ✅, P5 worker split ✅).
- Open items of closed phases as separate tasks: P6 (collector config `c806dce` not validated — risk), P7 drills, P5 drills.

**Next task:** owner chooses the next phase; then re-check its plan against the code and list required approvals (working agreement, `docs/learning-roadmap.md` §7).
