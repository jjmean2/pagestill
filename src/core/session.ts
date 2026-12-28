import { EventEmitter } from "node:events";
import { platform } from "node:os";
import puppeteer, { type Browser, type CDPSession, type Page, type Target } from "puppeteer-core";
import {
  activateProcess,
  isLocalListener,
  DEFAULT_PORT,
  DEFAULT_PROFILE_DIR,
  explainActivePortError,
  isPortOpen,
  launchChrome,
  probe,
  readDevToolsActivePort,
} from "./chrome.js";

export interface ConnectOptions {
  port?: number;
  /** Launch a dedicated Chrome if nothing answers on the port (default true). */
  launch?: boolean;
  chromePath?: string;
  profileDir?: string;
  /** Explicit DevTools websocket endpoint; skips probing/launching. */
  wsEndpoint?: string;
  /** Experimental: attach to the everyday Chrome via its DevToolsActivePort file. */
  autoConnect?: boolean;
  /** URL to open when launching Chrome. */
  url?: string;
  /** Progress messages for the user (e.g. "approve the prompt in Chrome"). */
  log?: (message: string) => void;
}

/** Resolve with the promise's value, or with `fallback` after `ms` (tabs that are asleep never answer). */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((r) => {
      timer = setTimeout(() => r(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const AUTO_CONNECT_TIMEOUT_MS = 60_000;

export interface TabInfo {
  page: Page;
  url: string;
  title: string;
}

export type SessionEvents = {
  change: [];
  /** The in-page hotkey (Alt+Shift+S) was pressed on this page. */
  hotkey: [Page];
  disconnected: [];
  /** Main-frame navigation, including same-document (pushState) route changes. */
  navigated: [Page, string];
};

const SIGNAL_BINDING = "__pagestillSignal";
// Runs in each top-level document: reports focus/visibility so pagestill can follow the tab the
// user is looking at, and turns Alt+Shift+S into a capture request.
const SIGNAL_SCRIPT = `(() => {
  if (window.top !== window || window.__pagestillInstalled) return;
  window.__pagestillInstalled = true;
  const send = (t) => { try { window.${SIGNAL_BINDING}(t); } catch {} };
  addEventListener("focus", () => send("focus"));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") send("visible"); });
  addEventListener("keydown", (e) => {
    if (e.altKey && e.shiftKey && e.code === "KeyS") { e.preventDefault(); e.stopImmediatePropagation(); send("capture"); }
  }, true);
})();`;

export class BrowserSession extends EventEmitter<SessionEvents> {
  readonly browser: Browser;
  readonly endpoint: string;
  /** True when pagestill launched Chrome itself (vs attaching to one already running). */
  readonly launched: boolean;
  private tabs = new Map<Page, TabInfo>();
  private sessions = new Map<Page, Promise<CDPSession>>();
  /** One registration per page, so everyone who adds it waits for the same setup to finish. */
  private adding = new WeakMap<Page, Promise<void>>();
  private showing?: Promise<{ page: Page; opened: boolean }>;
  private _active: Page | undefined;
  /** When true the active tab follows browser focus; false once the user pins a tab. */
  follow = true;
  /** Called once for every page pagestill sees (used by archivers' prepare hook). */
  onPageAdded?: (page: Page) => Promise<void> | void;

  private constructor(browser: Browser, endpoint: string, launched: boolean) {
    super();
    this.browser = browser;
    this.endpoint = endpoint;
    this.launched = launched;
  }

  static async connect(opts: ConnectOptions = {}, onPageAdded?: (page: Page) => Promise<void> | void): Promise<BrowserSession> {
    const port = opts.port ?? DEFAULT_PORT;
    let endpoint = opts.wsEndpoint;
    let launched = false;
    if (!endpoint && opts.autoConnect) {
      const active = readDevToolsActivePort();
      if ("error" in active) throw new Error(explainActivePortError(active));
      endpoint = active.endpoint;
      opts.log?.(`Connecting to your Chrome on port ${active.port}. If Chrome asks to allow remote debugging, click Allow.`);
    }
    if (!endpoint) endpoint = await probe(port);
    if (!endpoint) {
      if (await isPortOpen(port)) {
        throw new Error(
          `Port ${port} is in use but doesn't offer DevTools discovery (/json/version).\n` +
            "If that is Chrome with remote debugging turned on at chrome://inspect, the port alone isn't enough: " +
            "use --auto-connect (it reads the full address from Chrome's DevToolsActivePort file).\n" +
            "Otherwise choose another --port.",
        );
      }
      if (opts.launch === false) throw new Error(`Nothing is listening on port ${port} (and --no-launch was given).`);
      endpoint = await launchChrome({
        port,
        chromePath: opts.chromePath,
        profileDir: opts.profileDir ?? DEFAULT_PROFILE_DIR,
        url: opts.url,
      });
      launched = true;
    }
    const connecting = puppeteer.connect({
      browserWSEndpoint: endpoint,
      // Never resize the user's tabs on connect.
      defaultViewport: null,
      protocolTimeout: 180_000,
    });
    const browser = opts.autoConnect
      ? await Promise.race([
          connecting,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("Chrome didn't accept the connection within 60s. Did you click Allow in Chrome's prompt?")),
              AUTO_CONNECT_TIMEOUT_MS,
            ),
          ),
        ])
      : await connecting;
    const session = new BrowserSession(browser, endpoint, launched);
    session.onPageAdded = onPageAdded;
    await session.init();
    return session;
  }

  private async init() {
    this.browser.on("disconnected", () => this.emit("disconnected"));
    this.browser.on("targetcreated", (t: Target) => void this.onTarget(t));
    this.browser.on("targetchanged", (t: Target) => void this.onTargetChanged(t));
    this.browser.on("targetdestroyed", (t: Target) => this.onTargetDestroyed(t));
    const pages = await this.browser.pages();
    await Promise.all(pages.map((p) => this.addPage(p)));
    await this.pickInitialActive();
  }

  get active(): Page | undefined {
    return this._active;
  }

  get activeTab(): TabInfo | undefined {
    return this._active ? this.tabs.get(this._active) : undefined;
  }

  listTabs(): TabInfo[] {
    return [...this.tabs.values()];
  }

  /** Pin a tab (stops following focus). Pass undefined to go back to auto-follow. */
  pin(page: Page | undefined) {
    if (page) {
      this.follow = false;
      this._active = page;
    } else {
      this.follow = true;
    }
    this.emit("change");
  }

  /**
   * Put Chrome in front of the user: the active tab's window comes up (restored if minimized),
   * or a new window opens when there is no tab (macOS keeps Chrome running with none).
   * With a URL, it opens in a new tab instead. The page shown becomes the active tab.
   */
  show(url?: string): Promise<{ page: Page; opened: boolean }> {
    if (url) return this.showNow(url);
    // Pressing the key again before the window is up must not open a second one.
    this.showing ??= this.showNow().finally(() => (this.showing = undefined));
    return this.showing;
  }

  private async showNow(url?: string): Promise<{ page: Page; opened: boolean }> {
    // No active tab but some open: e.g. a new-tab page, which can't report its focus. Take the newest.
    let page = url ? undefined : (this._active ?? [...this.tabs.keys()].at(-1));
    const opened = !page;
    if (!page) {
      // A tab in the front window when there is one; Chrome makes a window when there isn't.
      page = await this.browser.newPage(this.tabs.size ? undefined : { type: "window" });
      await this.addPage(page);
      if (url) await page.goto(url).catch(() => {});
    }
    await page.bringToFront();
    await this.restoreWindow(page);
    await this.activateApp();
    if (this._active !== page) {
      this._active = page;
      this.emit("change");
    }
    return { page, opened };
  }

  private async restoreWindow(page: Page) {
    try {
      const cdp = await this.cdp(page);
      const { windowId, bounds } = await cdp.send("Browser.getWindowForTarget");
      if (bounds.windowState === "minimized") await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    } catch {}
  }

  /** bringToFront raises the window inside Chrome, but macOS may leave the app behind the terminal. */
  private async activateApp() {
    if (platform() !== "darwin") return;
    try {
      const cdp = await this.browser.target().createCDPSession();
      const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
      await cdp.detach().catch(() => {});
      const pid = processInfo.find((p) => p.type === "browser")?.id;
      // The pid means nothing here if Chrome runs on another machine (--ws, or a forwarded port).
      if (pid && (await isLocalListener(pid, this.endpoint))) await activateProcess(pid);
    } catch {}
  }

  /** A CDP session per page, reused for emulation and screenshots. */
  cdp(page: Page): Promise<CDPSession> {
    let s = this.sessions.get(page);
    if (!s) {
      s = page.createCDPSession();
      this.sessions.set(page, s);
    }
    return s;
  }

  async disconnect() {
    for (const s of this.sessions.values()) await (await s).detach().catch(() => {});
    await this.browser.disconnect();
  }

  private async onTarget(t: Target) {
    if (t.type() !== "page") return;
    const page = await t.page().catch(() => null);
    if (page) await this.addPage(page);
  }

  private async onTargetChanged(t: Target) {
    if (t.type() !== "page") return;
    const page = await t.page().catch(() => null);
    if (!page) return;
    const info = this.tabs.get(page);
    if (!info) return this.addPage(page);
    info.url = page.url();
    info.title = await within(page.title(), 1500, info.title);
    this.emit("change");
  }

  private onTargetDestroyed(t: Target) {
    for (const page of this.tabs.keys()) {
      if (page.target() === t) {
        this.tabs.delete(page);
        this.sessions.delete(page);
        if (this._active === page) {
          this._active = this.tabs.keys().next().value;
          this.follow = true;
        }
        this.emit("change");
        return;
      }
    }
  }

  /** Resolves when the page is fully set up, also if targetcreated or show() started adding it first. */
  private addPage(page: Page): Promise<void> {
    let p = this.adding.get(page);
    if (!p) this.adding.set(page, (p = this.register(page)));
    return p;
  }

  private async register(page: Page) {
    const info: TabInfo = { page, url: page.url(), title: "" };
    this.tabs.set(page, info);
    page.on("close", () => this.onTargetDestroyed(page.target()));
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      info.url = frame.url();
      this.emit("navigated", page, frame.url());
    });
    info.title = await within(page.title(), 1500, "");
    await this.install(page);
    this.emit("change");
  }

  private async install(page: Page) {
    const url = page.url();
    // chrome://, devtools:// and extension pages can't be scripted
    if (/^(chrome|devtools|chrome-extension|edge|about:(?!blank))/.test(url)) return;
    // Discarded/frozen tabs (Chrome's Memory Saver) may never answer: don't let them block startup.
    await within(
      (async () => {
        await page.exposeFunction(SIGNAL_BINDING, (type: string) => this.onSignal(page, type));
        await page.evaluateOnNewDocument(SIGNAL_SCRIPT);
        await page.evaluate(SIGNAL_SCRIPT).catch(() => {});
        await this.onPageAdded?.(page);
      })(),
      5000,
      undefined,
    );
  }

  private onSignal(page: Page, type: string) {
    if (this.follow && this._active !== page) {
      this._active = page;
      this.emit("change");
    }
    if (type === "capture") this.emit("hotkey", page);
  }

  private async pickInitialActive() {
    const states = await Promise.all(
      [...this.tabs.keys()].map(async (page) => {
        const s = await within(
          page.evaluate(() => ({ focus: document.hasFocus(), visible: document.visibilityState === "visible" })),
          1500,
          { focus: false, visible: false },
        );
        return { page, ...s };
      }),
    );
    const isWeb = (p: Page) => /^https?:|^file:/.test(p.url());
    this._active =
      states.find((s) => s.focus)?.page ??
      states.find((s) => s.visible && isWeb(s.page))?.page ??
      states.find((s) => s.visible)?.page ??
      states[0]?.page;
    this.emit("change");
  }
}
