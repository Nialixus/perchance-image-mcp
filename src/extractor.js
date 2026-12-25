import net from "node:net";

const IGNORED_HOST_PATTERNS = [
  /(^|\.)cloudflare\.com$/i,
  /(^|\.)google-analytics\.com$/i,
  /(^|\.)googletagmanager\.com$/i,
  /(^|\.)doubleclick\.net$/i,
  /(^|\.)googlesyndication\.com$/i,
  /(^|\.)googleapis\.com$/i,
  /(^|\.)gstatic\.com$/i
];

const IGNORED_PATH_PATTERNS = [
  /\/cdn-cgi\//i,
  /favicon/i,
  /apple-touch-icon/i,
  /generatorAppManifest/i,
  /\/analytics\.js$/i,
  /\/gtag\/js/i
];

const IMAGE_EXT_PATTERN = /\.(png|jpe?g|webp|gif|avif)(?:$|[?#&])/i;
const IMAGE_HINT_PATTERN = /\/(image|img|generated|output|storage|media|uploads?)\b|image-generation|user\.uploads\.dev|user-uploads/i;
const JSON_IMAGE_KEY_PATTERN = /^(url|image|imageurl|image_url|src|result|output|generated|file|href|dataurl|data_url)$/i;
const CLOUDFLARE_PATTERN = /verifying you are human|performing security verification|just a moment|attention required.*cloudflare|checking your browser/i;

/** Builds the Perchance api-06 URL with all supported query parameters. */
export function buildPerchanceUrl(params) {
  const target = new URL("https://perchance.org/api-06");
  const {
    prompt,
    negativePrompt,
    count,
    orientation,
    resolution,
    guidanceScale,
    seed,
    removeBackground,
    view,
    style,
    ethnicity,
    ethnicityFemale2,
    ethnicityMale,
    breed,
    saveTitle,
    saveDescription,
    format = "json"
  } = params;

  target.searchParams.set("prompt", prompt);
  if (negativePrompt) target.searchParams.set("negativePrompt", negativePrompt);
  if (count && count > 1) target.searchParams.set("count", String(count));
  if (resolution) {
    target.searchParams.set("resolution", resolution);
  } else if (orientation) {
    target.searchParams.set("orientation", orientation);
  } else {
    target.searchParams.set("resolution", "768x512");
  }
  if (guidanceScale !== undefined) target.searchParams.set("guidanceScale", String(guidanceScale));
  if (seed !== undefined) target.searchParams.set("seed", String(seed));
  if (removeBackground) target.searchParams.set("removeBackground", "true");
  if (view && view !== "auto") target.searchParams.set("view", view);
  if (style && style !== "none") target.searchParams.set("style", style);
  if (ethnicity && ethnicity !== "any") target.searchParams.set("ethnicity", ethnicity);
  if (ethnicityFemale2 && ethnicityFemale2 !== "any") {
    target.searchParams.set("ethnicityFemale2", ethnicityFemale2);
  }
  if (ethnicityMale && ethnicityMale !== "any") {
    target.searchParams.set("ethnicityMale", ethnicityMale);
  }
  if (breed && breed !== "auto") target.searchParams.set("breed", breed);
  if (saveTitle) target.searchParams.set("saveTitle", saveTitle);
  if (saveDescription) target.searchParams.set("saveDescription", saveDescription);
  target.searchParams.set("format", format);
  return target.href;
}

/** Returns true if page title/body indicates a Cloudflare verification challenge. */
export function isCloudflareChallenge(title = "", bodyText = "") {
  return CLOUDFLARE_PATTERN.test(`${title} ${bodyText}`);
}

/** Returns true if hostname resolves to a public host (blocks localhost/private IPs). */
export function isPublicHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return false;
  const family = net.isIP(h);
  if (family === 4) {
    const p = h.split(".").map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return false;
    if (p[0] === 169 && p[1] === 254) return false;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    if (p[0] === 192 && p[1] === 168) return false;
    return true;
  }
  if (family === 6) {
    return !(h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd"));
  }
  return true;
}

/** Returns true if a URL should be ignored as a non-generated static/infra asset. */
export function isIgnoredUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return true;
  if (rawUrl.startsWith("data:image/")) return false;
  if (rawUrl.startsWith("blob:")) return false;
  try {
    const u = new URL(rawUrl);
    if (!["http:", "https:"].includes(u.protocol)) return true;
    if (!isPublicHost(u.hostname)) return true;
    if (IGNORED_HOST_PATTERNS.some((re) => re.test(u.hostname))) return true;
    const pathAndQuery = u.pathname + u.search;
    if (IGNORED_PATH_PATTERNS.some((re) => re.test(pathAndQuery))) return true;
    return false;
  } catch {
    return true;
  }
}

/** Extracts a structured Perchance api-06 JSON result (single or batch). */
export function parseApi06Result(payload) {
  if (!payload || typeof payload !== "object") return null;

  // Unwrap postMessage envelopes like { type: "result", ... } or { data: { ... } }
  const obj = payload.result && typeof payload.result === "object" ? payload.result : payload;

  if (obj.ok === false && obj.error) {
    return { ok: false, error: String(obj.error), items: [] };
  }

  // Batch format: { ok: true, urls: [...], seeds: [...] }
  if (Array.isArray(obj.urls) && obj.urls.length > 0) {
    const seeds = Array.isArray(obj.seeds) ? obj.seeds : [];
    const dataUrls = Array.isArray(obj.dataUrls) ? obj.dataUrls : [];
    const items = obj.urls
      .map((url, idx) => ({
        url: typeof url === "string" && !isIgnoredUrl(url) ? url : null,
        dataUrl: typeof dataUrls[idx] === "string" && dataUrls[idx].startsWith("data:image/")
          ? dataUrls[idx]
          : null,
        seed: seeds[idx] ?? null
      }))
      .filter((item) => item.url || item.dataUrl);
    if (items.length > 0) return { ok: true, items };
  }

  // Single format: { ok: true, url, dataUrl, seed }
  const validUrl = typeof obj.url === "string" && !isIgnoredUrl(obj.url) ? obj.url : null;
  const validDataUrl =
    typeof obj.dataUrl === "string" && obj.dataUrl.startsWith("data:image/") ? obj.dataUrl : null;
  if (validUrl || validDataUrl) {
    return {
      ok: true,
      items: [{ url: validUrl, dataUrl: validDataUrl, seed: obj.seed ?? null }]
    };
  }

  return null;
}

/** Extracts candidate image URLs (http/https/data:image) from arbitrary text or HTML. */
export function collectImageUrls(source, { allowAnyImageKey = false } = {}) {
  if (!source || typeof source !== "string") return [];
  const found = new Set();

  if (source.startsWith("data:image/")) {
    found.add(source);
    return [...found];
  }

  const dataUrlPattern = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi;
  for (const match of source.matchAll(dataUrlPattern)) {
    found.add(match[0]);
  }

  const httpPatterns = [
    /https?:\\?\/\\?\/[^"'\s<>\\]+(?:\\\/[^"'\s<>\\]+)*/gi,
    /https?:\/\/[^"'\s<>]+/gi
  ];

  for (const pattern of httpPatterns) {
    for (const match of source.matchAll(pattern)) {
      const candidate = match[0]
        .replaceAll("\\/", "/")
        .replaceAll("\\u0026", "&")
        .replaceAll("&amp;", "&")
        .replace(/[),.;}\]]+$/g, "");

      if (isIgnoredUrl(candidate)) continue;
      try {
        const u = new URL(candidate);
        const pathAndQuery = (u.pathname + u.search).toLowerCase();
        if (allowAnyImageKey || IMAGE_EXT_PATTERN.test(pathAndQuery) || IMAGE_HINT_PATTERN.test(u.hostname + u.pathname)) {
          found.add(u.href);
        }
      } catch {
        // Ignore malformed URLs
      }
    }
  }

  return [...found];
}

/** Recursively extracts image URLs from a parsed JSON value. */
export function extractFromJson(value, urls = new Set(), depth = 0) {
  if (depth > 30 || value == null) return urls;
  if (typeof value === "string") {
    for (const u of collectImageUrls(value)) urls.add(u);
  } else if (Array.isArray(value)) {
    for (const item of value) extractFromJson(item, urls, depth + 1);
  } else if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && JSON_IMAGE_KEY_PATTERN.test(key)) {
        for (const u of collectImageUrls(item, { allowAnyImageKey: true })) urls.add(u);
      }
      extractFromJson(item, urls, depth + 1);
    }
  }
  return urls;
}

/** Scores a candidate image URL so permanent full-size outputs rank above proxies/thumbnails. */
export function scoreImageUrl(value) {
  let score = 0;
  if (/user\.uploads\.dev/i.test(value)) score += 10;
  if (value.startsWith("data:image/")) score += 6;
  if (/image-generation|user-uploads|generated|output|result/i.test(value)) score += 5;
  if (/thumb|thumbnail|preview|small|icon|avatar|logo/i.test(value)) score -= 8;
  if (IMAGE_EXT_PATTERN.test(value)) score += 3;
  return score;
}

/** Sanitizes a filename prefix. */
export function safeFilename(value) {
  return value.replace(/[^a-z0-9._-]+/gi, "_").replace(/^[._]+|[._]+$/g, "").slice(0, 80) || "perchance-image";
}

/** Parses a data:image/*;base64,... URL into a Buffer and contentType. */
export function parseDataImageUrl(dataUrl) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!match) throw new Error("Unsupported or malformed data:image URL.");
  const contentType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], "base64");
  return { buffer, contentType };
}
