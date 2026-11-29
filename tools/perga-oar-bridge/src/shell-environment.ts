import { spawn } from "node:child_process";
import { asRecord, asString } from "./bridge-helpers.ts";

const CAPTURE_TIMEOUT_MS = 6_000;
// The terminal bridge limits the raw snapshot to 1 MiB. JSON escapes can expand it.
const MAX_JSON_LENGTH = 6 * 1024 * 1024 + 32;

// Perga adds discovery directories to the bridge PATH for legacy launches.
// Start the login shell with the execution account's PATH before those additions.
const originalPath = process.env.PERGA_OAR_TERMINAL_PATH;
delete process.env.PERGA_OAR_TERMINAL_PATH;

function readSnapshot(bridgePath: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bridgePath, ["shell-env"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let failure: string | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    const stop = (reason: string) => {
      if (failure !== undefined) return;
      failure = reason;
      child.kill("SIGTERM");
      // A stale helper may ignore SIGTERM or leave its output pipes open.
      child.stdout.destroy();
      child.stderr.destroy();
      forceKill = setTimeout(() => child.kill("SIGKILL"), 100);
    };
    const cancel = () => stop("capture cancelled");
    const timer = setTimeout(() => stop("capture timed out"), CAPTURE_TIMEOUT_MS);
    signal.addEventListener("abort", cancel, { once: true });

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_JSON_LENGTH) stop("snapshot exceeded its size limit");
    });
    // User-controlled diagnostics can include secrets. Report only the outcome.
    child.stderr.resume();
    child.once("error", (error: NodeJS.ErrnoException) => {
      failure ??= error.code ?? "could not run terminal bridge";
    });
    child.once("close", (code, childSignal) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      signal.removeEventListener("abort", cancel);
      if (failure !== undefined) reject(new Error(failure));
      else if (code !== 0) reject(new Error(`terminal bridge exited with ${childSignal ?? code}`));
      else resolve(output);
    });
  });
}

export async function captureShellEnvironment(
  rawOptions: unknown,
  cwd: string,
  signal: AbortSignal,
): Promise<Record<string, string | null> | undefined> {
  const options = asRecord(rawOptions);
  const bridgePath = asString(options?.bridgePath);
  if (!bridgePath) return undefined;
  signal.throwIfAborted();

  const preserve = Array.isArray(options?.preserveKeys)
    ? options.preserveKeys.filter((key): key is string => typeof key === "string")
    : [];
  const childEnv = { ...process.env };
  if (originalPath === "") delete childEnv.PATH;
  else if (originalPath !== undefined) childEnv.PATH = originalPath.slice(1);
  for (const key of preserve) delete childEnv[key];

  try {
    const output = await readSnapshot(bridgePath, cwd, childEnv, signal);
    const captured = asRecord(asRecord(JSON.parse(output))?.env);
    if (!captured || Object.entries(captured).some(([key, value]) =>
      typeof value !== "string" || !key || /[=\0]/.test(key) || value.includes("\0"))) {
      throw new Error("invalid snapshot");
    }
    const overlay: Record<string, string | null> = Object.create(null);
    for (const key of Object.keys(process.env)) overlay[key] = null;
    Object.assign(overlay, captured);
    for (const key of preserve) overlay[key] = Object.hasOwn(process.env, key) ? (process.env[key] ?? null) : null;
    signal.throwIfAborted();
    return overlay;
  } catch (error) {
    signal.throwIfAborted();
    const reason = error instanceof SyntaxError ? "invalid snapshot" :
      error instanceof Error ? error.message : "capture failed";
    process.stderr.write(`perga-oar-bridge: shell environment unavailable (${reason}); using the launch environment.\n`);
    return undefined;
  }
}
