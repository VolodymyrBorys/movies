import { describe, expect, it } from "vitest";
import { metricsRegistry } from "./metrics.ts";

// Runs before any test resets the registry: checks the state right after import.
describe("metrics registry at startup", () => {
  it("pre-creates counter series at 0 so increase() sees the first event", async () => {
    const text = await metricsRegistry.metrics();

    for (const result of [
      "processed",
      "retry_scheduled",
      "dead_lettered",
      "reschedule_failed",
    ]) {
      expect(text).toContain(
        `outbox_events_total{result="${result}",service="movies-api"} 0`,
      );
    }
    for (const outcome of ["success", "failure"]) {
      expect(text).toContain(`auth_logins_total{outcome="${outcome}",service="movies-api"} 0`);
    }
    expect(text).toContain(`auth_sessions_cleanup_deleted_total{service="movies-api"} 0`);
    for (const outcome of ["completed", "budget_exhausted", "stopped", "error"]) {
      expect(text).toContain(`auth_sessions_cleanup_runs_total{outcome="${outcome}",service="movies-api"} 0`);
    }
    expect(text).toContain(`idempotency_keys_cleanup_deleted_total{service="movies-api"} 0`);
    for (const outcome of ["completed", "budget_exhausted", "stopped", "error"]) {
      expect(text).toContain(`idempotency_keys_cleanup_runs_total{outcome="${outcome}",service="movies-api"} 0`);
    }
    for (const outcome of ["ok", "error", "skipped"]) {
      expect(text).toContain(`review_stream_publish_total{outcome="${outcome}",service="movies-api"} 0`);
    }
    for (const outcome of ["done", "not_found", "cap", "client_closed", "shutdown", "busy"]) {
      expect(text).toContain(`review_stream_sessions_total{outcome="${outcome}",service="movies-api"} 0`);
    }
    expect(text).toContain(`review_stream_read_errors_total{service="movies-api"} 0`);
    // P12.6: never the failure reason as a label (/v1/metrics is public; enumeration).
    expect(text).not.toMatch(/auth_logins_total\{[^}]*(unknown_user|wrong_password)/);
    for (const result of ["hit", "miss", "error"]) {
      expect(text).toContain(
        `cache_requests_total{cache="movies_list",result="${result}",service="movies-api"} 0`,
      );
    }
  });
});
