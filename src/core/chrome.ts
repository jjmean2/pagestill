import { execFile, spawn } from "node:child_process";
import { connect as tcpConnect } from "node:net";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 9222;
export const DEFAULT_PROFILE_DIR = join(homedir(), ".pagestill", "chrome-profile");

const CANDIDATES: Record<string, string[]> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/microsoft-edge",
  ],
  win32: [
    join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
    join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
    join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
    join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
  ],
};

export function findChrome(): string | undefined {
  if (process.env.PAGESTILL_CHROME && existsSync(process.env.PAGESTILL_CHROME)) return process.env.PAGESTILL_CHROME;
  return (CANDIDATES[platform()] ?? []).find((p) => existsSync(p));
}

/** Returns the DevTools websocket URL if something answers on the port. */
export async function probe(port: number): Promise<string | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return undefined;
    const info = (await res.json()) as { webSocketDebuggerUrl?: string };
    return info.webSocketDebuggerUrl;
  } catch {
    return undefined;
  }
}

export interface LaunchOptions {
  port: number;
  chromePath?: string;
  profileDir: string;
  url?: string;
}

/**
 * Launch a detached Chrome with remote debugging on a dedicated profile.
 * Chrome 136+ refuses --remote-debugging-port on the default profile, so a separate
 * --user-data-dir is required; logins made there persist across runs.
 * The browser outlives pagestill on purpose: it is the user's working window.
 */
export async function launchChrome(opts: LaunchOptions): Promise<string> {
  const exe = opts.chromePath ?? findChrome();
  if (!exe) throw new Error("Chrome not found. Pass --chrome <path> or set PAGESTILL_CHROME.");
  mkdirSync(opts.profileDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${opts.port}`,
    `--user-data-dir=${opts.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    // keep background tabs rendering (batch capture, tab switching)
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    // extra flags, e.g. "--headless=new --no-sandbox" on CI or "--proxy-server=..."
    ...(process.env.PAGESTILL_CHROME_ARGS ?? "").split(/\s+/).filter(Boolean),
    opts.url ?? "about:blank",
  ];
  // Chrome's stderr goes to a file (not a pipe: the browser outlives pagestill) so failures can be explained.
  const logFile = join(opts.profileDir, "pagestill-chrome.log");
  const fd = openSync(logFile, "w");
  const child = spawn(exe, args, { detached: true, stdio: ["ignore", "ignore", fd] });
  closeSync(fd);
  child.unref();
  // A first start with a fresh profile on a cold machine (or CI) can take a while.
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const ws = await probe(opts.port);
    if (ws) return ws;
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const why = child.exitCode !== null ? `Chrome exited (code ${child.exitCode})` : `No answer within ${LAUNCH_TIMEOUT_MS / 1000}s`;
  let tail = "";
  try {
    tail = readFileSync(logFile, "utf8").trim().split("\n").slice(-8).join("\n");
  } catch {}
  throw new Error(
    `Chrome did not open a debugging port on ${opts.port}. ${why}.\n` +
      "If a Chrome using the same profile is already running without remote debugging, quit it first." +
      (tail ? `\nChrome's last output (${logFile}):\n${tail}` : ""),
  );
}

const LAUNCH_TIMEOUT_MS = 60_000;

/**
 * Experimental: connect to the user's everyday Chrome after they enabled remote debugging at
 * chrome://inspect/#remote-debugging (recent Chrome versions). Chrome writes the port and path
 * to DevToolsActivePort in its user data dir.
 */
export type ActivePort =
  | { endpoint: string; port: number }
  | { error: "missing" | "blocked" | "invalid"; file: string; detail?: string };

export function readDevToolsActivePort(userDataDir = defaultChromeUserDataDir()): ActivePort {
  const file = join(userDataDir, "DevToolsActivePort");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // macOS privacy protection (TCC) answers EPERM even though the file exists and is readable by mode
    if (code === "EPERM" || code === "EACCES") return { error: "blocked", file, detail: code };
    return { error: "missing", file, detail: code };
  }
  const [port, path] = text.split("\n").map((l) => l.trim());
  if (!port || !/^\d+$/.test(port) || !path?.startsWith("/")) return { error: "invalid", file, detail: text.slice(0, 80) };
  return { endpoint: `ws://127.0.0.1:${port}${path}`, port: Number(port) };
}

export function explainActivePortError(r: Exclude<ActivePort, { endpoint: string }>): string {
  switch (r.error) {
    case "missing":
      return (
        "Chrome's remote debugging is not enabled (no DevToolsActivePort file).\n" +
        "Open chrome://inspect/#remote-debugging in your everyday Chrome, turn on remote debugging, and keep Chrome running."
      );
    case "blocked":
      return (
        `macOS blocked reading ${r.file} (${r.detail}).\n` +
        "Chrome keeps the connection address there, and your terminal app isn't allowed to read Chrome's data folder.\n" +
        "Fix: System Settings → Privacy & Security → Full Disk Access → enable your terminal app (Terminal, iTerm, VS Code…), then restart it.\n" +
        "Or skip --auto-connect: plain `pagestill` opens its own Chrome where logins persist."
      );
    case "invalid":
      return `Unexpected DevToolsActivePort content in ${r.file}: ${JSON.stringify(r.detail)}`;
  }
}

/** True when something accepts TCP connections on the port. */
export function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = tcpConnect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(1000, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/**
 * macOS: whether process `pid` on this machine serves the DevTools endpoint. Checking the address
 * alone isn't enough: 127.0.0.1 can be a port forwarded to a Chrome on another machine.
 */
export function isLocalListener(pid: number, endpoint: string): Promise<boolean> {
  const { hostname, port } = new URL(endpoint);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname) || !port) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile("/usr/sbin/lsof", ["-nP", "-a", "-p", String(Math.trunc(pid)), `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 5000 }, (err, stdout) =>
      resolve(!err && stdout.trim() === String(Math.trunc(pid))),
    );
  });
}

/**
 * macOS: bring the app with this pid to the front. By pid, not by name: the pagestill Chrome
 * and the everyday Chrome are the same app running twice. Needs no extra permission.
 */
export function activateProcess(pid: number): Promise<void> {
  const script = `ObjC.import("AppKit"); const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Math.trunc(pid)}); if (app.isNil()) throw new Error("no such app"); app.activateWithOptions($.NSApplicationActivateAllWindows);`;
  return new Promise((resolve, reject) => {
    execFile("osascript", ["-l", "JavaScript", "-e", script], { timeout: 5000 }, (err) => (err ? reject(err) : resolve()));
  });
}

export function defaultChromeUserDataDir(): string {
  switch (platform()) {
    case "darwin":
      return join(homedir(), "Library", "Application Support", "Google", "Chrome");
    case "win32":
      return join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "User Data");
    default:
      return join(homedir(), ".config", "google-chrome");
  }
}
