# Current phase: none (next phase to be chosen by the owner)

_Read at session start. Active phase only; when a phase is chosen, move its plan here from `docs/learning/phases.md`. Previous: P1 open-items round (closed with open items 2026-12-12): `docs/learning/phases.md` → Phase 1 "Closure" (P1.0–P1.3 done/partial, P1.4/P1.5 deferred), details `docs/progress/observability.md`. Before it: P6 open item 1 closed 2026-12-12; P2 closed with open items 2026-12-11._

**Next task:** owner chooses (alternatives: P4.6 Redis replica + Sentinel; P5 live drills (worker SIGTERM, retry/DLQ); P1.4/P1.5 drills when there is time to wait for the `for:` windows).

**Drill prerequisite (any phase):** stop the kind workload while running drills against the host app (its worker competes for the host queues).
