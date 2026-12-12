import { z } from "zod";
import { MAX_EMAIL_LENGTH } from "../user-input.ts";
import { MAX_PASSWORD_LENGTH } from "../password.ts";

// Shape only: no email format check here — a malformed email is just an unknown user (401),
// so the 400 path tells an attacker nothing beyond "not a string / too long". The password is
// NOT trimmed (spaces are part of it). Upper bounds keep the work per request small; ×4
// because the length policy counts code points and this counts UTF-16 units.
export const loginBodySchema = z
  .object({
    email: z.string().min(1).max(MAX_EMAIL_LENGTH + 16),
    password: z.string().min(1).max(MAX_PASSWORD_LENGTH * 4),
  })
  .strict();

export type LoginBody = z.infer<typeof loginBodySchema>;
