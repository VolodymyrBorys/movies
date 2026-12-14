import { randomUUID } from "node:crypto";
import express from "express";
import { pinoHttp } from "pino-http";
import { logger } from "./infrastructure/logger.ts";
import { metricsMiddleware } from "./infrastructure/metrics.ts";
import { errorHandler } from "./utils/errors.ts";
import { router as moviesRoutes } from "./routes/movies.ts";
import { router as metricsRoutes } from "./routes/metrics.ts";
import { router as healthRoutes } from "./routes/health.ts";
import { router as ragRoutes } from "./routes/rag.ts";
import { router as reviewJobsRoutes } from "./routes/review-jobs.ts";
import { router as boardEventsRoutes } from "./routes/board-events.ts";
import { router as agentRoutes } from "./routes/agent.ts";
import { router as authRoutes } from "./routes/auth.ts";
import { router as mediaUploadsRoutes } from "./routes/media-uploads.ts";
import helmet from "helmet";

// Probes and Prometheus scrapes hit every few seconds per pod; access-logging them only adds
// noise (and, since 6B, documents in Elasticsearch). They are still counted in metrics (own
// `route` label); probe failures are logged in the route, scrape failures show up as a
// Prometheus `up == 0`. Same set as the untraced requests (isUntracedRequest, 6.4) minus the
// worker's `/metrics`, which has no pino-http.
const UNLOGGED_PATHS = new Set(["/healthz", "/readyz", "/v1/metrics"]);

export const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use(
  pinoHttp({
    logger,
    genReqId: () => randomUUID(),
    autoLogging: {
      ignore: (req) => UNLOGGED_PATHS.has((req.url ?? "").split("?")[0] ?? ""),
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) return "error";
      if (res.statusCode >= 400) return "warn";
      return "info";
    },
    customProps(req, res) {
      // userId (P12.4) is set by requireRole on protected routes; logged at response time.
      const userId = (res as express.Response).locals?.authUser?.id;
      return userId === undefined ? { requestId: req.id } : { requestId: req.id, userId };
    },
  }),
);

app.use((req, res, next) => {
  res.setHeader("x-request-id", String(req.id));
  next();
});

// Рахуємо запити до парсера, включно з помилками JSON.
app.use(metricsMiddleware);
app.use(healthRoutes);
app.use(express.json({ limit: "1mb" }));
app.use("/v1", metricsRoutes);
app.use("/v1", moviesRoutes);
app.use("/v1", ragRoutes);
app.use("/v1", reviewJobsRoutes);
app.use("/v1", boardEventsRoutes);
app.use("/v1", agentRoutes);
app.use("/v1", authRoutes);
app.use("/v1", mediaUploadsRoutes);

app.use((_req, res) => {
  res.status(404).json({
    error: {
      code: "ROUTE_NOT_FOUND",
      message: "Route not found",
    },
  });
});

app.use(errorHandler);
