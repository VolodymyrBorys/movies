import { Router } from "express";
import { login, logout, me } from "../modules/auth/auth.controller.ts";
import { loginBodySchema } from "../modules/auth/validation/login.ts";
import { asyncHandler } from "../utils/errors.ts";
import { rateLimit } from "../utils/rate-limit.ts";
import { validate } from "../utils/validate-query.ts";

// Auth endpoints (P12.3). Mechanism and threat model: docs/progress/auth.md.
// CSRF Origin check and route protection come in P12.4.
export const router = Router();

router.post(
  "/auth/login",
  validate("body", loginBodySchema),
  // Online guessing (T1) and scrypt threadpool load (T12): per IP + global, fail-closed.
  asyncHandler(rateLimit("auth_login")),
  asyncHandler(login),
);

router.post("/auth/logout", asyncHandler(logout));

router.get("/auth/me", asyncHandler(me));
