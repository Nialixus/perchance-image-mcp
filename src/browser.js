import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { isCloudflareChallenge } from "./extractor.js";

const PROFILE_DIR = path.resolve(
  process.env.PERCHANCE_BROWSER_PROFILE || path.join(os.homedir(), ".perchance-mcp-browser")
);
const CDP_URL = process.env.BROWSER_CDP_URL || "";
const CDP_PROFILE_DIR = path.resolve(
  process.env.PERCHANCE_CDP_PROFILE ||
    (process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "PerchanceMCPEdge")
      : path.join(os.homedir(), ".perchance-mcp-edge"))
);
const BROWSER_BIN = process.env.PERCHANCE_BROWSER_BIN || "";
const DEFAULT_HEADLESS = process.env.PERCHANCE_HEADLESS === "true";

let browser;
let context;
let ownsBrowser = false;
let launchedByUs = false;
let launchedChild = null;
let isCurrentSessionHeadless = DEFAULT_HEADLESS;
let exclusiveQueue = Promise.resolve();

/** Serializes browser generations so only one tab and one job run at a time. */
export function runExclusive(task) {
  const run = exclusiveQueue.then(task, task);
  exclusiveQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function findLocalBrowserBin() {
  const candidates = [
    BROWSER_BIN,
    // Windows
    process.env["ProgramFiles(x86)"] &&
      path.join(process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env.ProgramFiles &&
      path.join(process.env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env.ProgramFiles &&
      path.join(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"),
    process.env["ProgramFiles(x86)"] &&
      path.join(process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"),
    // macOS
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    // Linux
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean);

  for (const bin of candidates) {
    try {
      await fs.access(bin);
      return bin;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function waitForCDP(cdpUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      return await chromium.connectOverCDP(cdpUrl);
    } catch {
      // Browser still starting
    }
  }
  return null;
}

async function waitForCDPClose(cdpUrl, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpUrl.replace(/\/$/, "")}/json/version`, {
        signal: AbortSignal.timeout(500)
      });
      if (!res.ok) return;
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function connectOrLaunchCDP(cdpUrl, { forceVisible = false } = {}) {
  if (!forceVisible) {
    try {
      const existing = await chromium.connectOverCDP(cdpUrl);
      launchedByUs = false;
      launchedChild = null;
      isCurrentSessionHeadless = false;
      return existing;
    } catch {
      // Not listening yet; fall through to launch
    }
  }

  const parsed = new URL(cdpUrl);
  if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new Error(`Could not connect to remote CDP endpoint ${cdpUrl}.`);
  }
  const bin = await findLocalBrowserBin();
  if (!bin) {
    throw new Error("Could not locate local Edge/Chrome executable to launch for CDP.");
  }

  const port = parsed.port || "9222";
  const headless = forceVisible ? false : DEFAULT_HEADLESS;
  const launchArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${CDP_PROFILE_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble"
  ];
  if (headless) {
    launchArgs.push("--headless=new");
  } else if (!forceVisible) {
    launchArgs.push("--start-minimized");
  }
  launchArgs.push("about:blank");

  const child = spawn(bin, launchArgs, { detached: true, stdio: "ignore" });
  child.unref();

  const connected = await waitForCDP(cdpUrl, 15000);
  if (!connected) {
    try {
      child.kill();
    } catch {
      // Ignore kill failure
    }
    throw new Error(`Launched ${bin} on port ${port}, but CDP did not become ready in time.`);
  }

  launchedByUs = true;
  launchedChild = child;
  isCurrentSessionHeadless = headless;
  return connected;
}

function resetState() {
  browser = undefined;
  context = undefined;
  ownsBrowser = false;
  launchedByUs = false;
  launchedChild = null;
}

/** Acquires the shared BrowserContext, launching silently (headless) by default. */
export async function acquireBrowserContext({ forceVisible = false } = {}) {
  if (context) return context;

  if (CDP_URL) {
    browser = await connectOrLaunchCDP(CDP_URL, { forceVisible });
    context = browser.contexts()[0];
    if (!context) throw new Error("Connected browser has no available context.");
    ownsBrowser = false;
  } else {
    const headless = forceVisible ? false : DEFAULT_HEADLESS;
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless,
      viewport: { width: 1365, height: 900 },
      acceptDownloads: true
    });
    ownsBrowser = true;
    launchedByUs = true;
    isCurrentSessionHeadless = headless;
  }

  context.on("close", () => {
    resetState();
  });

  return context;
}

/** Enforces a single tab: reuses the first tab and closes any extra leftover tabs. */
export async function getSingleGenerationPage(ctx) {
  const pages = ctx.pages();
  if (pages.length === 0) {
    return ctx.newPage();
  }

  // Keep only the first tab; close any extra restored/leftover tabs
  for (let i = 1; i < pages.length; i++) {
    await pages[i].close().catch(() => {});
  }
  return pages[0];
}

/** Returns true if the current browser was launched in headless mode. */
export function isRunningHeadless() {
  return isCurrentSessionHeadless;
}

/** Relaunches a headless browser visibly so the user can complete Cloudflare verification. */
export async function relaunchVisibleBrowser() {
  await shutdownBrowserNow();
  if (CDP_URL) {
    await waitForCDPClose(CDP_URL, 5000);
  }
  return acquireBrowserContext({ forceVisible: true });
}

/** Cleans up after a generation: closes the finished tab and closes the browser. */
export async function finishBrowserSession(page) {
  if (launchedByUs || ownsBrowser) {
    await shutdownBrowserNow();
    return;
  }

  // Connected to an already-running browser: close the finished tab (and close browser if it was the last tab)
  if (page) {
    await page.close().catch(() => {});
  }
  if (browser) {
    await browser.close().catch(() => {});
  }
  resetState();
}

/** Sets the browser window state ("normal" or "minimized") via CDP. */
export async function setWindowState(ctx, page, windowState) {
  if (isCurrentSessionHeadless) return false;
  let cdp;
  try {
    cdp = await ctx.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    await cdp.send("Browser.setWindowBounds", {
      windowId,
      bounds: { windowState }
    });
    if (windowState === "normal") {
      await page.bringToFront().catch(() => {});
    }
    return true;
  } catch {
    return false;
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
}

/** Returns true ONLY when the main document itself is blocked by a Cloudflare challenge page. */
export async function isPageBlockedByCloudflare(page) {
  try {
    const state = await page.evaluate(() => {
      const hasGeneratorIframe = Boolean(document.querySelector("#outputIframeEl"));
      const title = document.title || "";
      const bodyText = (document.body?.innerText || "").slice(0, 500);
      return { hasGeneratorIframe, title, bodyText };
    });
    if (state.hasGeneratorIframe) return false;
    return isCloudflareChallenge(state.title, state.bodyText);
  } catch {
    return false;
  }
}

/** Closes the browser cleanly (terminating auto-launched CDP browsers too). */
export async function shutdownBrowserNow() {
  const currentBrowser = browser;
  const currentContext = context;
  const shouldTerminate = launchedByUs;
  const child = launchedChild;
  const wasOwned = ownsBrowser;

  resetState();

  try {
    if (wasOwned && currentContext) {
      await currentContext.close();
      return;
    }

    if (shouldTerminate && currentBrowser) {
      try {
        const cdp = await currentBrowser.newBrowserCDPSession();
        await cdp.send("Browser.close");
      } catch {
        // Fallback to killing spawned process if CDP Browser.close fails
      }
      await currentBrowser.close().catch(() => {});
      if (child && !child.killed) {
        await new Promise((r) => setTimeout(r, 400));
        try {
          child.kill();
        } catch {
          // Process already exited
        }
      }
      return;
    }

    if (currentBrowser) {
      await currentBrowser.close().catch(() => {});
    }
  } catch {
    // Ignore cleanup errors
  }
}
