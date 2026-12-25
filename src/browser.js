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
const HEADLESS_MODE = process.env.PERCHANCE_HEADLESS === "true";

let browser;
let context;
let ownsBrowser = false;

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

async function connectOrLaunchCDP(cdpUrl) {
  try {
    return await chromium.connectOverCDP(cdpUrl);
  } catch (initialError) {
    const parsed = new URL(cdpUrl);
    if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) {
      throw initialError;
    }
    const bin = await findLocalBrowserBin();
    if (!bin) throw initialError;

    const port = parsed.port || "9222";
    const launchArgs = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${CDP_PROFILE_DIR}`,
      "--no-first-run",
      "--no-default-browser-check"
    ];
    if (HEADLESS_MODE) {
      launchArgs.push("--headless=new");
    } else {
      launchArgs.push("--start-minimized");
    }

    const child = spawn(bin, launchArgs, { detached: true, stdio: "ignore" });
    child.unref();

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        return await chromium.connectOverCDP(cdpUrl);
      } catch {
        // Browser still starting
      }
    }
    throw new Error(`Launched ${bin} on port ${port}, but CDP did not become ready in time.`);
  }
}

/** Returns the shared Playwright BrowserContext (CDP or persistent context). */
export async function getBrowserContext() {
  if (context) return context;

  if (CDP_URL) {
    browser = await connectOrLaunchCDP(CDP_URL);
    context = browser.contexts()[0];
    if (!context) throw new Error("Connected browser has no available context.");
    ownsBrowser = false;
  } else {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: HEADLESS_MODE,
      args: HEADLESS_MODE ? [] : ["--start-minimized"],
      viewport: { width: 1365, height: 900 },
      acceptDownloads: true
    });
    ownsBrowser = true;
  }

  context.on("close", () => {
    context = undefined;
    browser = undefined;
  });

  return context;
}

/** Sets the browser window state ("normal" or "minimized") via CDP. */
export async function setWindowState(ctx, page, windowState) {
  if (HEADLESS_MODE) return false;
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

/** Checks if the current page is showing a Cloudflare security verification challenge. */
export async function isPageBlockedByCloudflare(page) {
  try {
    const title = await page.title().catch(() => "");
    const bodyText = await page
      .evaluate(() => (document.body?.innerText || "").slice(0, 500))
      .catch(() => "");
    if (isCloudflareChallenge(title, bodyText)) return true;
    return page.frames().some((f) => /challenges\.cloudflare\.com/i.test(f.url()));
  } catch {
    return false;
  }
}

/** Closes owned browser resources on shutdown. */
export async function closeBrowser() {
  try {
    if (ownsBrowser && context) await context.close();
    else if (browser) await browser.close();
  } catch {
    // Ignore cleanup errors on exit
  }
}
