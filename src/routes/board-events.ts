import { Router } from "express";
import { protect } from "../modules/auth/auth.middleware.ts";
import { streamBoardEvents } from "../modules/movies/board-events.controller.ts";
import { asyncHandler } from "../utils/errors.ts";

export const router = Router();

// Live board changes as SSE (B2, 2026-12-14, src/modules/movies/board-events.controller.ts).
// Viewer+ (owner decision D1): the board read itself is public, but a live stream holds a
// connection for ~2 min; anonymous visitors get the static board. GET is a safe method, so
// protect() skips the Origin check; same-origin requests carry the session cookie.
// Own path prefix so the edge can route it to the long-timeout rule `events` by prefix.
router.get("/board-events", ...protect("viewer"), asyncHandler(streamBoardEvents));
