// App users CLI (P12.2): the only way to create users (no public registration, decision A3 in
// docs/progress/auth.md). Writes PostgreSQL (`app_users`, `app_sessions`).
//
// Run (owner) — the npm scripts set SERVICE_NAME=movies-cli:
//   npm run users:create -- bob@example.io --role admin     (default role: viewer)
//   npm run users:set-password -- bob@example.io            (revokes all of bob's sessions)
//   npm run users:disable -- bob@example.io                 (revokes all of bob's sessions)
//
// The password is never an argument (shell history, `ps`): on a terminal it is prompted
// twice without echo; otherwise it is read from stdin (one trailing newline removed), e.g.
//   printf '%s' "$PW" | npm run users:create -- bob@example.io

import { parseArgs } from "node:util";
import { hashPassword, validateNewPassword } from "../src/modules/auth/password.ts";
import { parseRole, validateEmail } from "../src/modules/auth/user-input.ts";

const USAGE = [
  "usage: users.ts create <email> [--role admin|viewer]",
  "       users.ts set-password <email>",
  "       users.ts disable <email>",
].join("\n");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { role: { type: "string", default: "viewer" } },
});

/** Reads one line from the terminal without echoing it. Ctrl+C aborts. */
function promptHidden(question: string): Promise<string> {
  const { stdin, stderr } = process;
  stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise((resolve, reject) => {
    let input = "";
    const finish = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stderr.write("\n");
      if (error) reject(error);
      else resolve(input);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003") return finish(new Error("aborted"));
        if (char === "\u007f" || char === "\b") input = [...input].slice(0, -1).join("");
        else input += char;
      }
    };
    stdin.on("data", onData);
  });
}

async function readStdin(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += String(chunk);
  return data.replace(/\r?\n$/, "");
}

async function readNewPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const password = await readStdin();
    validateNewPassword(password);
    return password;
  }
  const password = await promptHidden("New password: ");
  validateNewPassword(password);
  if ((await promptHidden("Repeat password: ")) !== password) {
    throw new Error("passwords do not match");
  }
  return password;
}

async function main(): Promise<void> {
  const [command, emailArg, ...rest] = positionals;
  if (command === undefined || emailArg === undefined || rest.length > 0) throw new Error(USAGE);

  // Validate everything that needs no database first (fail before prompting / connecting).
  const email = validateEmail(emailArg);
  const role = parseRole(values.role ?? "viewer");
  if (command !== "create" && command !== "set-password" && command !== "disable") throw new Error(USAGE);
  if (command !== "create" && values.role !== "viewer") throw new Error("--role only applies to create");

  // Prompt and hash before connecting: no idle connection while a person types.
  const passwordHash = command === "disable" ? "" : await hashPassword(await readNewPassword());

  // Loaded only now: importing PostgreSQL validates the PG_* env (fail-fast).
  const { PG } = await import("../src/infrastructure/postgres.ts");
  const { usersRepository } = await import("../src/modules/auth/users.repository.ts");
  await PG.start();
  try {
    switch (command) {
      case "create": {
        const user = await usersRepository.createUser({ email, passwordHash, role });
        console.log(`created  ${user.email}  role=${user.role}  id=${user.id}`);
        break;
      }
      case "set-password":
      case "disable": {
        const result =
          command === "disable"
            ? await usersRepository.disableUser(email)
            : await usersRepository.setPassword(email, passwordHash);
        if (result === null) throw new Error(`no user ${email}`);
        console.log(
          `${command === "disable" ? "disabled" : "password set"}  ${email}  id=${result.userId}  sessions revoked=${result.revokedSessions}`,
        );
        break;
      }
    }
  } finally {
    await PG.closeConnection();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
