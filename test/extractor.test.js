import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPerchanceUrl,
  collectImageUrls,
  extractFromJson,
  isCloudflareChallenge,
  isIgnoredUrl,
  isPublicHost,
  parseApi06Result,
  parseDataImageUrl,
  safeFilename,
  scoreImageUrl
} from "../src/extractor.js";

test("buildPerchanceUrl maps all api-06 parameters and defaults", () => {
  const url = new URL(
    buildPerchanceUrl({
      prompt: "cyberpunk cat",
      negativePrompt: "blurry, watermark",
      count: 4,
      orientation: "square",
      guidanceScale: 9,
      seed: 42,
      removeBackground: true,
      view: "back",
      style: "ultra-raw skin v4",
      ethnicity: "east asian",
      ethnicityFemale2: "latina",
      ethnicityMale: "scandinavian",
      breed: "shiba",
      saveTitle: "Cat",
      saveDescription: "Neon cat",
      format: "json"
    })
  );
  assert.equal(url.origin + url.pathname, "https://perchance.org/api-06");
  assert.equal(url.searchParams.get("prompt"), "cyberpunk cat");
  assert.equal(url.searchParams.get("negativePrompt"), "blurry, watermark");
  assert.equal(url.searchParams.get("count"), "4");
  assert.equal(url.searchParams.get("orientation"), "square");
  assert.equal(url.searchParams.get("resolution"), null);
  assert.equal(url.searchParams.get("guidanceScale"), "9");
  assert.equal(url.searchParams.get("seed"), "42");
  assert.equal(url.searchParams.get("removeBackground"), "true");
  assert.equal(url.searchParams.get("view"), "back");
  assert.equal(url.searchParams.get("style"), "ultra-raw skin v4");
  assert.equal(url.searchParams.get("ethnicity"), "east asian");
  assert.equal(url.searchParams.get("ethnicityFemale2"), "latina");
  assert.equal(url.searchParams.get("ethnicityMale"), "scandinavian");
  assert.equal(url.searchParams.get("breed"), "shiba");
  assert.equal(url.searchParams.get("format"), "json");
});

test("buildPerchanceUrl lets resolution override orientation and defaults to 768x512", () => {
  const withBoth = new URL(buildPerchanceUrl({ prompt: "a", orientation: "square", resolution: "512x768" }));
  assert.equal(withBoth.searchParams.get("resolution"), "512x768");
  assert.equal(withBoth.searchParams.get("orientation"), null);

  const withNeither = new URL(buildPerchanceUrl({ prompt: "a" }));
  assert.equal(withNeither.searchParams.get("resolution"), "768x512");
});

test("parseApi06Result parses single, batch, and error payloads", () => {
  const single = parseApi06Result({
    ok: true,
    url: "https://user.uploads.dev/file/abc.jpg",
    seed: 12345
  });
  assert.deepEqual(single, {
    ok: true,
    items: [{ url: "https://user.uploads.dev/file/abc.jpg", dataUrl: null, seed: 12345 }]
  });

  const batch = parseApi06Result({
    type: "result",
    result: {
      ok: true,
      urls: ["https://user.uploads.dev/file/1.png", "https://user.uploads.dev/file/2.png"],
      seeds: [100, 101]
    }
  });
  assert.equal(batch.ok, true);
  assert.equal(batch.items.length, 2);
  assert.equal(batch.items[1].seed, 101);

  const err = parseApi06Result({ ok: false, error: "prompt blocked" });
  assert.deepEqual(err, { ok: false, error: "prompt blocked", items: [] });
});

test("isCloudflareChallenge detects security verification pages", () => {
  assert.equal(isCloudflareChallenge("Just a moment...", "Verifying you are human"), true);
  assert.equal(isCloudflareChallenge("Image API - Perchance", "Generating image..."), false);
});

test("isPublicHost blocks localhost and private IP ranges", () => {
  assert.equal(isPublicHost("localhost"), false);
  assert.equal(isPublicHost("127.0.0.1"), false);
  assert.equal(isPublicHost("10.0.0.5"), false);
  assert.equal(isPublicHost("192.168.1.10"), false);
  assert.equal(isPublicHost("172.16.0.1"), false);
  assert.equal(isPublicHost("::1"), false);
  assert.equal(isPublicHost("perchance.org"), true);
  assert.equal(isPublicHost("user.uploads.dev"), true);
});

test("isIgnoredUrl filters Cloudflare, analytics, and favicons", () => {
  assert.equal(isIgnoredUrl("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/foo"), true);
  assert.equal(isIgnoredUrl("https://perchance.org/favicon.ico"), true);
  assert.equal(isIgnoredUrl("https://perchance.org/apple-touch-icon.png"), true);
  assert.equal(isIgnoredUrl("https://www.google-analytics.com/analytics.js"), true);
  assert.equal(isIgnoredUrl("https://user.uploads.dev/file/abc123.png"), false);
  assert.equal(isIgnoredUrl("data:image/png;base64,iVBORw0KGgo="), false);
  assert.equal(isIgnoredUrl("blob:https://perchance.org/1234"), false);
});

test("collectImageUrls preserves escaped URLs containing the letter 's'", () => {
  const escaped = '{"url":"https:\\/\\/user.uploads.dev\\/file\\/sunset_sample.png"}';
  const urls = collectImageUrls(escaped);
  assert.deepEqual(urls, ["https://user.uploads.dev/file/sunset_sample.png"]);
});

test("collectImageUrls ignores Cloudflare cdn-cgi URLs", () => {
  const html = `
    <script src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/orchestrate"></script>
    <link rel="icon" href="https://perchance.org/apple-touch-icon.png">
  `;
  assert.deepEqual(collectImageUrls(html), []);
});

test("extractFromJson extracts nested image URLs and data URLs", () => {
  const payload = {
    status: "ok",
    result: {
      imageUrl: "https://image-generation.perchance.org/downloadTempImage?fileName=abc.jpg",
      preview: "data:image/png;base64,iVBORw0KGgo="
    }
  };
  const urls = [...extractFromJson(payload)];
  assert.equal(urls.includes("https://image-generation.perchance.org/downloadTempImage?fileName=abc.jpg"), true);
  assert.equal(urls.includes("data:image/png;base64,iVBORw0KGgo="), true);
});

test("scoreImageUrl prefers permanent user.uploads.dev over proxy and thumbnails", () => {
  const perm = scoreImageUrl("https://user.uploads.dev/file/abc.png");
  const proxy = scoreImageUrl("https://image-generation.perchance.org/api/downloadTemporaryImageViaProxy?t=1");
  const thumb = scoreImageUrl("https://example.com/thumb/small.png");
  assert.ok(perm > proxy);
  assert.ok(proxy > thumb);
});

test("parseDataImageUrl decodes base64 data URLs", () => {
  const { buffer, contentType } = parseDataImageUrl("data:image/png;base64,aGVsbG8=");
  assert.equal(contentType, "image/png");
  assert.equal(buffer.toString("utf8"), "hello");
});

test("safeFilename sanitizes unsafe characters", () => {
  assert.equal(safeFilename("../my file:test?.png"), "my_file_test_.png");
  assert.equal(safeFilename("   "), "perchance-image");
});
