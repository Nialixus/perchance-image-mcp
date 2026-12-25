import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  buildPerchanceUrl,
  collectImageUrls,
  extractFromJson,
  isIgnoredUrl,
  isPublicHost,
  parseApi06Result,
  parseDataImageUrl,
  safeFilename,
  scoreImageUrl
} from "./extractor.js";
import {
  acquireBrowserContext,
  finishBrowserSession,
  getSingleGenerationPage,
  isPageBlockedByCloudflare,
  isRunningHeadless,
  relaunchVisibleBrowser,
  runExclusive,
  setWindowState,
  shutdownBrowserNow
} from "./browser.js";

const server = new McpServer({
  name: "perchance-image-mcp",
  version: "1.1.0"
});

const DEFAULT_OUTPUT = path.resolve(
  process.env.PERCHANCE_OUTPUT_DIR || path.join(os.homedir(), "Pictures", "Perchance")
);
const MAX_IMAGE_BYTES = Number(process.env.PERCHANCE_MAX_IMAGE_BYTES || 30 * 1024 * 1024);
const MIN_CAPTURED_IMAGE_BYTES = 4096;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_INLINE_IMAGES = 4;

const EXTENSION_BY_TYPE = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif"
};

const ETHNICITY_ENUM = z.enum([
  "any",
  "random",
  "caucasian",
  "western european",
  "scandinavian",
  "eastern european",
  "baltian",
  "southeastern european",
  "north american",
  "black",
  "nilotic",
  "west african",
  "east asian",
  "southeast asian",
  "south asian",
  "central asian",
  "pamirian",
  "latina",
  "middle eastern",
  "native american",
  "pacific islander",
  "mixed"
]);

const BREED_ENUM = z.enum([
  "auto",
  "any",
  "random",
  "german shepherd",
  "golden retriever",
  "labrador retriever",
  "siberian husky",
  "rottweiler",
  "doberman",
  "great dane",
  "boxer",
  "cane corso",
  "bernese mountain dog",
  "akita",
  "english mastiff"
]);

function isGeneratorFrame(frame, mainFrame) {
  if (frame === mainFrame) return false;
  const url = frame.url();
  if (!url || url === "about:blank" || url.startsWith("chrome-error://")) return false;
  try {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    if (/(^|\.)cloudflare\.com$/i.test(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function readFrameData(frame) {
  return frame.evaluate(() => {
    const imgs = [...document.querySelectorAll("img")]
      .map((img) => ({
        src: img.currentSrc || img.src || img.getAttribute("src") || img.getAttribute("data-src") || "",
        width: img.naturalWidth || 0,
        height: img.naturalHeight || 0
      }))
      .filter((item) => Boolean(item.src));

    const links = [...document.querySelectorAll("a, source")]
      .flatMap((el) => [el.href, el.src, el.getAttribute("href"), el.getAttribute("src")])
      .filter(Boolean);

    const jsonBlocks = [
      ...document.querySelectorAll('script[type="application/json"], pre, code')
    ].map((el) => el.textContent || "");

    const bodyText = document.body?.innerText || "";
    return { imgs, links, jsonBlocks, bodyText };
  });
}

function tryParseJsonString(raw) {
  const trimmed = raw.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

async function inspectFrames(page) {
  const mainFrame = page.mainFrame();
  const candidates = [];
  let apiResult = null;

  // 1. Check postMessage payloads captured on main frame
  const messages = await page.evaluate(() => window.__perchanceMessages || []).catch(() => []);
  for (const msg of messages) {
    const parsed = parseApi06Result(msg);
    if (parsed) apiResult = parsed;
    for (const url of extractFromJson(msg)) {
      candidates.push({ url, frame: mainFrame });
    }
  }

  // 2. Check generator iframes (#outputIframeEl, etc.)
  for (const frame of page.frames()) {
    if (!isGeneratorFrame(frame, mainFrame)) continue;
    try {
      const frameData = await readFrameData(frame);

      for (const source of [...frameData.jsonBlocks, frameData.bodyText]) {
        const jsonObj = tryParseJsonString(source);
        if (jsonObj) {
          const parsed = parseApi06Result(jsonObj);
          if (parsed) apiResult = parsed;
          for (const url of extractFromJson(jsonObj)) {
            candidates.push({ url, frame });
          }
        }
        for (const url of collectImageUrls(source)) {
          candidates.push({ url, frame });
        }
      }

      for (const img of frameData.imgs) {
        if (isIgnoredUrl(img.src)) continue;
        if (img.width > 0 && img.width < 64 && img.height > 0 && img.height < 64) continue;
        candidates.push({ url: img.src, frame });
      }

      for (const link of frameData.links) {
        for (const url of collectImageUrls(link)) {
          candidates.push({ url, frame });
        }
      }
    } catch {
      // Frame may be navigating or cross-origin restricted
    }
  }

  return { apiResult, candidates };
}

async function detectPageStatus(page) {
  if (await isPageBlockedByCloudflare(page)) {
    return "Waiting on Cloudflare security verification in the browser window.";
  }
  const title = await page.title().catch(() => "");
  const mainFrame = page.mainFrame();
  for (const frame of page.frames()) {
    if (!isGeneratorFrame(frame, mainFrame)) continue;
    const text = await frame
      .evaluate(() => (document.body?.innerText || "").slice(0, 200))
      .catch(() => "");
    if (/generating/i.test(text)) {
      return `Generator is still running: "${text.trim().slice(0, 120)}"`;
    }
  }
  return `Page title: "${title || "unknown"}"`;
}

async function fetchBlobFromFrame(frame, blobUrl) {
  const result = await frame.evaluate(async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Blob fetch failed: HTTP ${res.status}`);
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Failed to read blob as data URL."));
      reader.readAsDataURL(blob);
    });
  }, blobUrl);
  return parseDataImageUrl(result);
}

async function fetchImageBytes(ctx, item) {
  if (item.buffer) {
    return { buffer: item.buffer, contentType: item.contentType };
  }

  if (item.dataUrl && item.dataUrl.startsWith("data:image/")) {
    return parseDataImageUrl(item.dataUrl);
  }

  const url = item.url;
  if (!url) throw new Error("No image URL or data available to download.");

  if (url.startsWith("data:image/")) {
    return parseDataImageUrl(url);
  }

  if (url.startsWith("blob:")) {
    return fetchBlobFromFrame(item.frame, url);
  }

  const parsed = new URL(url);
  if (!["https:", "http:"].includes(parsed.protocol) || !isPublicHost(parsed.hostname)) {
    throw new Error("The extracted image URL did not pass the public-host safety check.");
  }

  const response = await ctx.request.get(url, {
    timeout: 60000,
    failOnStatusCode: false,
    headers: { Referer: "https://perchance.org/" }
  });
  if (!response.ok()) {
    throw new Error(`Image download failed for ${url}: HTTP ${response.status()}`);
  }

  const contentType = (response.headers()["content-type"] || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!contentType.startsWith("image/")) {
    throw new Error(`Expected an image response from ${url}, received "${contentType || "unknown"}".`);
  }

  const buffer = await response.body();
  return { buffer, contentType };
}

async function saveImageBuffer(buffer, contentType, sourceUrl, outputDir, filenameBase, suffix = "") {
  if (!buffer.length) throw new Error("The image response was empty.");
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image exceeds the configured ${MAX_IMAGE_BYTES} byte limit.`);
  }

  let ext = EXTENSION_BY_TYPE[contentType];
  if (!ext && sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
    ext = path.extname(new URL(sourceUrl).pathname);
  }
  ext = ext || ".png";

  await fs.mkdir(outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = path.join(outputDir, `${safeFilename(filenameBase)}-${stamp}${suffix}${ext}`);
  await fs.writeFile(filePath, buffer, { flag: "wx" });
  return { filePath, bytes: buffer.length, contentType };
}

function attachNetworkCapture(page, capturedNetworkImages, capturedJsonResults) {
  page.on("response", async (response) => {
    try {
      const status = response.status();
      if (status < 200 || status >= 300) return;

      const url = response.url();
      if (isIgnoredUrl(url)) return;

      const contentType = (response.headers()["content-type"] || "")
        .split(";")[0]
        .trim()
        .toLowerCase();

      if (contentType.startsWith("image/")) {
        const buffer = await response.body();
        if (buffer.length >= MIN_CAPTURED_IMAGE_BYTES && buffer.length <= MAX_IMAGE_BYTES) {
          capturedNetworkImages.push({ url, contentType, buffer });
        }
        return;
      }

      if (contentType.includes("json") && /perchance\.org|image-generation/i.test(url)) {
        const text = await response.text();
        if (text.length <= 250_000) {
          const parsed = parseApi06Result(JSON.parse(text));
          if (parsed) capturedJsonResults.push(parsed);
        }
      }
    } catch {
      // Ignore closed/aborted responses
    }
  });
}

async function waitForGeneration(ctx, page, options, capturedNetworkImages, capturedJsonResults) {
  const { timeoutMs, expectedCount, format } = options;
  const deadline = Date.now() + timeoutMs;
  let broughtToFrontForCloudflare = false;
  let cloudflareDetectedSince = 0;

  while (Date.now() < deadline) {
    const blocked = await isPageBlockedByCloudflare(page);
    if (blocked) {
      if (!cloudflareDetectedSince) cloudflareDetectedSince = Date.now();
      const blockedForMs = Date.now() - cloudflareDetectedSince;
      if (blockedForMs >= 5000) {
        if (isRunningHeadless()) {
          const err = new Error("Cloudflare verification detected while headless.");
          err.code = "CLOUDFLARE_HEADLESS";
          throw err;
        }
        if (!broughtToFrontForCloudflare) {
          await setWindowState(ctx, page, "normal");
          broughtToFrontForCloudflare = true;
        }
      }
    } else {
      cloudflareDetectedSince = 0;
      if (broughtToFrontForCloudflare) {
        await setWindowState(ctx, page, "minimized");
        broughtToFrontForCloudflare = false;
      }
    }

    if (format === "redirect") {
      const currentUrl = page.url();
      if (!currentUrl.includes("perchance.org/api-06") && !isIgnoredUrl(currentUrl)) {
        return [{ url: currentUrl, seed: null, frame: page.mainFrame() }];
      }
    }

    const { apiResult, candidates } = await inspectFrames(page);
    const structuredResult = apiResult || capturedJsonResults[capturedJsonResults.length - 1];

    if (structuredResult) {
      if (!structuredResult.ok) {
        throw new Error(`Perchance API returned error: ${structuredResult.error}`);
      }
      if (structuredResult.items.length >= expectedCount) {
        return structuredResult.items.slice(0, expectedCount).map((item) => ({
          ...item,
          frame: page.mainFrame()
        }));
      }
    }

    if (format !== "json") {
      if (capturedNetworkImages.length >= expectedCount) {
        return capturedNetworkImages.slice(-expectedCount);
      }
      const unique = new Map();
      for (const item of candidates) {
        if (!unique.has(item.url)) unique.set(item.url, item);
      }
      if (unique.size >= expectedCount) {
        const sorted = [...unique.values()].sort(
          (a, b) => scoreImageUrl(b.url) - scoreImageUrl(a.url)
        );
        return sorted.slice(0, expectedCount);
      }
    }

    await page.waitForTimeout(1000);
  }

  const status = await detectPageStatus(page);
  throw new Error(`Timed out waiting for ${expectedCount} generated image(s) (${timeoutMs} ms). ${status}`);
}

server.registerTool(
  "generate_perchance_image",
  {
    title: "Generate Perchance image(s)",
    description:
      "Generate 1–20 AI images via Perchance api-06 in a local browser (silent in background unless Cloudflare " +
      "requires manual verification). Supports negativePrompt, orientation/resolution, guidanceScale, seed, " +
      "removeBackground, camera view, style presets, ethnicity/breed options, permanent hosted URLs, and local saving.",
    inputSchema: {
      prompt: z.string().min(1).max(8000).describe("Image-generation prompt"),
      negativePrompt: z.string().max(4000).optional().describe("Things to avoid in the image"),
      count: z.number().int().min(1).max(20).default(1).describe("Number of images to generate (1–20)"),
      orientation: z
        .enum(["square", "portrait", "landscape"])
        .optional()
        .describe("Shorthand for resolution: square (768x768), portrait (512x768), landscape (768x512)"),
      resolution: z
        .enum(["512x512", "512x768", "768x512", "768x768", "1024x1024", "1024x768", "768x1024"])
        .optional()
        .describe("Explicit image dimensions (overrides orientation if both set; defaults to 768x512)"),
      guidanceScale: z
        .number()
        .min(1)
        .max(30)
        .optional()
        .describe("Prompt adherence (1–30; default 7, or 6 for V4, 9–12 for strict rear views)"),
      seed: z
        .number()
        .int()
        .optional()
        .describe("Base seed for reproducible composition (batch image #i uses seed + i - 1)"),
      removeBackground: z
        .boolean()
        .default(false)
        .describe("Return transparent-background output"),
      view: z
        .enum(["auto", "back", "front", "side", "averted"])
        .optional()
        .describe("Camera angle control"),
      style: z
        .enum(["none", "ultra-raw skin", "ultra-raw skin v3", "ultra-raw skin v4", "ultra-raw skin v1"])
        .optional()
        .describe("Built-in Perchance api-06 style preset"),
      ethnicity: ETHNICITY_ENUM.optional().describe("Optional ethnicity guidance (woman/girl subject)"),
      ethnicityFemale2: ETHNICITY_ENUM.optional().describe("Optional ethnicity for second woman in two-woman prompts"),
      ethnicityMale: ETHNICITY_ENUM.optional().describe("Optional ethnicity guidance (man/boy subject)"),
      breed: BREED_ENUM.optional().describe("Big dog breed override when prompt mentions a dog"),
      saveTitle: z.string().max(200).optional().describe("Optional hosted metadata title"),
      saveDescription: z.string().max(500).optional().describe("Optional hosted metadata description"),
      format: z
        .enum(["json", "html", "redirect"])
        .default("json")
        .describe("API response mode (json returns permanent URLs and seeds)"),
      timeoutSeconds: z.number().int().min(15).max(600).default(180).describe("Wait timeout in seconds"),
      outputDir: z.string().optional().describe("Optional absolute destination folder"),
      filename: z.string().optional().describe("Optional filename prefix"),
      download: z
        .boolean()
        .default(true)
        .describe("Save generated image(s) to outputDir (set false to return hosted URLs only)"),
      returnInlineImage: z
        .boolean()
        .optional()
        .describe("Include image bytes inline in MCP response (defaults to true for count=1, false for batches)")
    }
  },
  async (params) =>
    runExclusive(async () => {
      let ctx;
      let page;
      try {
        ctx = await acquireBrowserContext();
        const targetUrl = buildPerchanceUrl(params);

        async function runAttempt(activeCtx) {
          page = await getSingleGenerationPage(activeCtx);

          await page.addInitScript(() => {
            window.__perchanceMessages = [];
            window.addEventListener("message", (event) => {
              if (window.__perchanceMessages.length < 100) {
                window.__perchanceMessages.push(event.data);
              }
            });
          });

          const capturedNetworkImages = [];
          const capturedJsonResults = [];
          attachNetworkCapture(page, capturedNetworkImages, capturedJsonResults);

          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 90000 });

          return waitForGeneration(
            activeCtx,
            page,
            {
              timeoutMs: params.timeoutSeconds * 1000,
              expectedCount: params.count,
              format: params.format
            },
            capturedNetworkImages,
            capturedJsonResults
          );
        }

        let items;
        try {
          items = await runAttempt(ctx);
        } catch (err) {
          if (err?.code === "CLOUDFLARE_HEADLESS") {
            ctx = await relaunchVisibleBrowser();
            items = await runAttempt(ctx);
          } else {
            throw err;
          }
        }

      const destDir = path.resolve(params.outputDir || DEFAULT_OUTPUT);
      const prefix = params.filename || "perchance";
      const includeInline = params.returnInlineImage ?? params.count === 1;
      const lines = [`Generated ${items.length} Perchance image(s).`];
      const content = [];
      let inlineCount = 0;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const suffix = items.length > 1 ? `-${i + 1}` : "";
        let saved = null;
        let fetched = null;

        if (params.download || (includeInline && inlineCount < MAX_INLINE_IMAGES)) {
          fetched = await fetchImageBytes(ctx, item);
        }

        if (params.download && fetched) {
          saved = await saveImageBuffer(
            fetched.buffer,
            fetched.contentType,
            item.url,
            destDir,
            prefix,
            suffix
          );
        }

        const label = items.length > 1 ? `[#${i + 1}] ` : "";
        if (saved) lines.push(`${label}File: ${saved.filePath}`);
        if (item.url && !item.url.startsWith("data:")) lines.push(`${label}URL: ${item.url}`);
        if (item.seed !== null && item.seed !== undefined) lines.push(`${label}Seed: ${item.seed}`);
        if (saved) lines.push(`${label}Type: ${saved.contentType} (${saved.bytes} bytes)`);

        if (
          includeInline &&
          fetched &&
          inlineCount < MAX_INLINE_IMAGES &&
          fetched.buffer.length <= MAX_INLINE_IMAGE_BYTES
        ) {
          content.push({
            type: "image",
            data: fetched.buffer.toString("base64"),
            mimeType: fetched.contentType
          });
          inlineCount++;
        }
      }

      content.unshift({ type: "text", text: lines.join("\n") });
      return { content };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: `Perchance generation failed: ${error.message}` }]
      };
      } finally {
        await finishBrowserSession(page);
      }
    })
);

const transport = new StdioServerTransport();
await server.connect(transport);

async function shutdown() {
  await shutdownBrowserNow();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
