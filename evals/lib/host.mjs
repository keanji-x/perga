import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Environment variables stripped before launching an isolated Perga.Host. */
export const STRIPPED_ENV_KEYS = [
  "Kestrel__Endpoints__Http__Url",
  "ASPNETCORE_URLS",
  "PERGA_URLS",
  "PERGA_DATA_DIR",
  "PERGA_DB_PATH",
  "PERGA_INSTALL_DIR",
  "PERGA_STATIC_WEB_DIR",
  "PERGA_TEMPLATES_DIR",
  "PERGA_AUTH_REQUIRE",
  "PERGA_AUTH_INGRESS_MODE",
  "PERGA_AUTH_COOKIE_SECURE",
  "PERGA_AUTH_ALLOW_INSECURE_HTTP",
  "PERGA_AUTH_PUBLIC_ORIGIN",
  "PERGA_TRUST_FORWARDED_HEADERS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];

/**
 * Build a sanitized environment for an isolated Perga.Host instance.
 * Exported as a pure helper so tests can assert env isolation without spawning processes.
 */
export function buildIsolatedEnv(baseEnv, opts = {}) {
  const passSet = new Set(opts.passEnv ?? []);
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIPPED_ENV_KEYS.includes(k) && !passSet.has(k)) continue;
    env[k] = v;
  }
  env.PERGA_NO_OPEN = "1";
  if (opts.dataDir) env.PERGA_DATA_DIR = opts.dataDir;
  if (opts.templatesDir) env.PERGA_TEMPLATES_DIR = path.resolve(opts.templatesDir);
  if (opts.oarBridgeScript) env.PERGA_OAR_BRIDGE_SCRIPT = path.resolve(opts.oarBridgeScript);
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) {
    env[k] = String(v);
  }
  return env;
}

/** Discover built Perga.Host binary or fall back to dotnet run. */
export function resolveHostCommand(repoRoot, explicitBin) {
  if (explicitBin) {
    return { command: path.resolve(explicitBin), args: ["--urls", "http://127.0.0.1:0"] };
  }
  const candidates = [
    path.join(repoRoot, "src/Perga.Host/bin/Debug/net11.0/Perga.Host"),
    path.join(repoRoot, "src/Perga.Host/bin/Release/net11.0/Perga.Host"),
  ];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return { command: bin, args: ["--urls", "http://127.0.0.1:0"] };
    }
  }
  const homeDotnet = path.join(os.homedir(), ".dotnet", "dotnet");
  const dotnetCmd = fs.existsSync(homeDotnet) ? homeDotnet : "dotnet";
  return {
    command: dotnetCmd,
    args: ["run", "--project", path.join(repoRoot, "src/Perga.Host/Perga.Host.csproj"), "--no-build", "--", "--urls", "http://127.0.0.1:0"],
  };
}

export function discoverOarBridge(repoRoot) {
  const candidate = path.join(repoRoot, "tools/perga-oar-bridge/dist/perga-oar-bridge.mjs");
  return fs.existsSync(candidate) ? candidate : undefined;
}

export function parseListeningUrl(text) {
  const m = text.match(/Now listening on:\s*(https?:\/\/127\.0\.0\.1:\d+)/i);
  return m ? m[1] : null;
}

async function waitForHealthz(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Host at ${url} did not pass /healthz within ${timeoutMs}ms`);
}

async function exchangeLocalLaunchToken(url, dataDir) {
  const tokenPath = path.join(dataDir, "runtime", "local-launch-token");
  if (!fs.existsSync(tokenPath)) return null;
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  if (!token) return null;
  const res = await fetch(`${url}/api/v1/auth/local`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Failed to exchange local launch token at ${url} (${res.status}): ${text.slice(0, 200)}`);
  }
  const cookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie")].filter(Boolean);
  const pairs = cookies.map((c) => c.split(";")[0]?.trim()).filter(Boolean);
  return pairs.length > 0 ? pairs.join("; ") : null;
}

/**
 * Start an isolated Perga.Host arm, or connect to an already-running external URL.
 */
export async function startArmHost(armName, opts = {}) {
  if (opts.url) {
    const url = opts.url.replace(/\/+$/, "");
    await waitForHealthz(url, opts.startupTimeoutMs ?? 15_000);
    return { arm: armName, url, external: true, dataDir: null, authCookie: opts.authCookie ?? null, stop: async () => {} };
  }

  const repoRoot = opts.repoRoot ?? process.cwd();
  const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), `perga-eval-${armName}-`));
  const logPath = path.join(dataDir, "host.log");
  const { command, args } = resolveHostCommand(repoRoot, opts.hostBin);
  const oarBridgeScript = opts.oarBridgeScript ?? process.env.PERGA_OAR_BRIDGE_SCRIPT ?? discoverOarBridge(repoRoot);
  const env = buildIsolatedEnv(process.env, {
    dataDir,
    templatesDir: opts.templatesDir,
    oarBridgeScript,
    extraEnv: opts.extraEnv,
    passEnv: opts.passEnv,
  });

  const child = spawn(command, args, { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  let combinedLog = "";
  let resolvedUrl = null;
  let spawnErrored = false;

  const urlPromise = new Promise((resolve, reject) => {
    const timeoutMs = opts.startupTimeoutMs ?? 30_000;
    const timer = setTimeout(() => {
      reject(new Error(`Arm ${armName} did not report listening URL within ${timeoutMs}ms.\nLog:\n${combinedLog.slice(-1500)}`));
    }, timeoutMs);

    const onChunk = (buf) => {
      const text = buf.toString("utf8");
      logStream.write(text);
      if (!resolvedUrl) {
        combinedLog += text;
        const found = parseListeningUrl(combinedLog);
        if (found) {
          resolvedUrl = found;
          combinedLog = "";
          clearTimeout(timer);
          resolve(found);
        }
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);
    child.once("error", (err) => {
      spawnErrored = true;
      if (!resolvedUrl) {
        clearTimeout(timer);
        reject(new Error(`Arm ${armName} failed to spawn "${command}": ${err.message}`));
      }
    });
    child.once("exit", (code, signal) => {
      if (!resolvedUrl) {
        clearTimeout(timer);
        reject(new Error(`Arm ${armName} exited early (code=${code}, signal=${signal}).\nLog:\n${combinedLog.slice(-1500)}`));
      }
    });
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (!spawnErrored && child.exitCode === null && child.signalCode === null && !child.killed) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          resolve();
        }, 5_000);
        child.once("exit", () => { clearTimeout(killTimer); resolve(); });
      });
    }
    logStream.end();
    if (!opts.keepData) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };

  try {
    const url = await urlPromise;
    await waitForHealthz(url, 15_000);
    const authCookie = await exchangeLocalLaunchToken(url, dataDir);
    return { arm: armName, url, external: false, dataDir, logPath, authCookie, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
