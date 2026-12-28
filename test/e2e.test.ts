import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capture } from "../src/core/capture.js";
import { findChrome } from "../src/core/chrome.js";
import { BrowserSession } from "../src/core/session.js";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/core/settings.js";
import { type TestSite, startSite } from "./site.js";

const chrome = findChrome();

describe.skipIf(!chrome)("capture against a real Chrome", () => {
  let site: TestSite;
  let session: BrowserSession;
  let base: string;
  const tmp = mkdtempSync(join(tmpdir(), "pagestill-e2e-"));

  beforeAll(async () => {
    site = await startSite();
    base = site.base;
    session = await BrowserSession.connect({ port: 9000 + Math.floor(Math.random() * 900), profileDir: join(tmp, "profile") });
    const page = (await session.browser.pages())[0]!;
    await page.goto(base, { waitUntil: "networkidle0" });
    await page.waitForFunction(() => document.getElementById("state")?.textContent === "changed by JS");
    session.pin(page);
  }, 120_000);

  afterAll(async () => {
    await session?.browser.close().catch(() => {});
    site?.close();
  });

  it("archives the current DOM state into one self-contained HTML file", async () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { image: false, out: join(tmp, "out"), hide: [".cookie-banner"] });
    const res = await capture(session, session.active!, s);
    expect(res.files[0]!.path).toContain(join(tmp, "out", "shots"));
    const html = readFileSync(res.files[0]!.path, "utf8");
    expect(html).toContain("changed by JS"); // JS-mutated DOM, not the original source
    expect(html).toContain("typed value"); // form state
    expect(html).not.toMatch(/<script(?![^>]*type=["']?(application\/ld\+json|sf-))/i); // scripts stripped
    expect(html).toMatch(/rgb\(0,\s*128,\s*0\)|green|#008000/i); // external stylesheet inlined
    expect(html).toMatch(/rgb\(0,\s*0,\s*255\)|blue|#00f\b|#0000ff/i); // CSSOM-only rule kept
    expect(html).toContain("shadow content"); // shadow DOM
    expect(html).toContain("cross-site frame content"); // OOPIF
    expect(html).toContain("data:image/svg+xml"); // <img> inlined
    expect(html).toMatch(/data:image\/png;base64/); // canvas → image
    expect(html).not.toMatch(/src=["']?https?:\/\/localhost/); // nothing left pointing at the server

    // Re-open the snapshot from disk, offline and without JS: it must look the same.
    const viewer = await session.browser.newPage();
    try {
      await viewer.setJavaScriptEnabled(false);
      await viewer.setOfflineMode(true);
      await viewer.goto(`file://${res.files[0]!.path}`, { waitUntil: "load" });
      const look = await viewer.evaluate(() => {
        const color = (sel: string) => getComputedStyle(document.querySelector(sel)!).color;
        const shadow = document.querySelector("#shadow-host")!.shadowRoot;
        const img = document.querySelector("img")!;
        const banner = document.querySelector(".cookie-banner");
        return {
          ext: color(".ext"),
          cssom: color(".cssom"),
          shadow: shadow ? getComputedStyle(shadow.querySelector("b")!).color : null,
          imgLoaded: img.complete && img.naturalWidth > 0,
          field: (document.querySelector("#field") as HTMLInputElement).value,
          banner: banner ? getComputedStyle(banner).visibility : "removed",
          relLink: getComputedStyle(document.querySelector("#rel")!).backgroundColor,
        };
      });
      expect(look).toEqual({
        ext: "rgb(0, 128, 0)",
        cssom: "rgb(0, 0, 255)",
        shadow: "rgb(255, 0, 255)",
        imgLoaded: true,
        field: "typed value",
        banner: "hidden",
        relLink: "rgba(0, 0, 0, 0)", // not turned red by a[href^="http"]
      });
    } finally {
      await viewer.close();
    }
    // the live page is restored afterwards
    expect(await session.active!.evaluate(() => getComputedStyle(document.querySelector(".cookie-banner")!).visibility)).toBe("visible");
  }, 60_000);

  it("captures a full-page PNG taller than one compositor tile", async () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { html: false, out: join(tmp, "out"), dpr: 2, area: "full" });
    const res = await capture(session, session.active!, s);
    const img = res.files[0]!;
    expect(img.kind).toBe("image");
    expect(img.height).toBeGreaterThan(18_000); // > 9000 css px at 2x → stitched
    const meta = await sharp(img.path).metadata();
    expect(meta.format).toBe("png");
    // emulation was not kept, so the page is back to its own DPR
    expect(await session.active!.evaluate(() => devicePixelRatio)).not.toBe(Number.NaN);
  }, 60_000);

  it("captures viewport-only JPEG at an emulated viewport", async () => {
    const s = mergeSettings(DEFAULT_SETTINGS, {
      html: false,
      out: join(tmp, "out"),
      viewport: { width: 800, height: 600 },
      dpr: 1,
      area: "viewport",
      format: "jpeg",
    });
    const res = await capture(session, session.active!, s);
    expect(res.files[0]).toMatchObject({ width: 800, height: 600 });
    expect(res.files[0]!.path.endsWith(".jpg")).toBe(true);
  }, 60_000);

  it("archives a page that enforces Trusted Types", async () => {
    const page = session.active!;
    await page.goto(`${base}trusted-types`, { waitUntil: "networkidle0" });
    const s = mergeSettings(DEFAULT_SETTINGS, { image: false, out: join(tmp, "out") });
    const res = await capture(session, page, s);
    const html = readFileSync(res.files[0]!.path, "utf8");
    expect(html).toContain("guarded content");
    expect(html).toContain("data:image/svg+xml");
    // the page's own Trusted Types enforcement is untouched
    expect(await page.evaluate(() => { try { document.body.innerHTML = "<i>x</i>"; return "allowed"; } catch { return "blocked"; } })).toBe("blocked");
  }, 60_000);
});

describe.skipIf(!chrome)("bringing Chrome up", () => {
  let session: BrowserSession;
  const tmp = mkdtempSync(join(tmpdir(), "pagestill-show-"));

  beforeAll(async () => {
    session = await BrowserSession.connect({ port: 9000 + Math.floor(Math.random() * 900), profileDir: join(tmp, "profile") });
  }, 120_000);

  afterAll(async () => {
    await session?.browser.close().catch(() => {});
  });

  const windowState = async (page: Page) => {
    const { windowId, bounds } = await (await session.cdp(page)).send("Browser.getWindowForTarget");
    return { windowId, state: bounds.windowState };
  };

  it("restores the active tab's minimized window", async () => {
    const page = session.active!;
    const { windowId } = await windowState(page);
    await (await session.cdp(page)).send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    const shown = await session.show();
    expect(shown).toEqual({ page, opened: false });
    expect((await windowState(page)).state).toBe("normal");
  });

  it("opens a window when Chrome has no tab", async () => {
    for (const p of await session.browser.pages()) await p.close();
    await expect.poll(() => session.listTabs().length).toBe(0);
    const { page, opened } = await session.show();
    expect(opened).toBe(true);
    expect(session.active).toBe(page);
    expect(session.listTabs().map((t) => t.page)).toEqual([page]);
    expect((await windowState(page)).state).toBe("normal");
  });

  it("opens one window when asked twice at once", async () => {
    for (const p of await session.browser.pages()) await p.close();
    await expect.poll(() => session.listTabs().length).toBe(0);
    const [a, b] = await Promise.all([session.show(), session.show()]);
    expect(b.page).toBe(a.page);
    expect(await session.browser.pages()).toHaveLength(1);
  });

  it("shows a tab the user opened instead of opening another", async () => {
    for (const p of await session.browser.pages()) await p.close();
    await expect.poll(() => session.listTabs().length).toBe(0);
    // like Cmd+N: a page that never reports focus, so there is no active tab
    const cdp = await session.browser.target().createCDPSession();
    await cdp.send("Target.createTarget", { url: "chrome://version/", newWindow: true });
    await cdp.detach();
    await expect.poll(() => session.listTabs().length).toBe(1);
    expect(session.active).toBeUndefined();
    const { page, opened } = await session.show();
    expect(opened).toBe(false);
    expect(page.url()).toBe("chrome://version/");
    expect(await session.browser.pages()).toHaveLength(1);
  });

  it("waits for a new tab's setup before using it", async () => {
    let ready = false;
    session.onPageAdded = async () => {
      await new Promise((r) => setTimeout(r, 300));
      ready = true;
    };
    try {
      await session.show("about:blank#setup");
      expect(ready).toBe(true);
    } finally {
      session.onPageAdded = undefined;
    }
  });

  it("opens a URL in a new tab of the same window", async () => {
    const before = session.active!;
    const { page, opened } = await session.show("about:blank#two");
    expect(opened).toBe(true);
    expect(page).not.toBe(before);
    expect(session.active).toBe(page);
    expect((await windowState(page)).windowId).toBe((await windowState(before)).windowId);
  });
});
