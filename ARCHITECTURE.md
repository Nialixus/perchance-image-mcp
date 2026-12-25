# Architecture

## Purpose
Local stdio MCP server that generates 1–20 AI images via `https://perchance.org/api-06` in a local Edge/Chromium browser, returning permanent hosted URLs, seeds, local file paths, and optional inline MCP image previews.

## Stack
- Node.js 20+ (ESM)
- `@modelcontextprotocol/sdk` (stdio MCP server)
- `playwright` (CDP connection / auto-launched Edge or persistent Chromium)
- `zod` (tool input schema validation)
- `node:test` (built-in unit test runner)

## Folder map
- `src/index.js` — MCP server entrypoint, `generate_perchance_image` tool, iframe/postMessage/network polling, batch downloads, inline image responses.
- `src/browser.js` — CDP auto-launch (`--start-minimized` or `PERCHANCE_HEADLESS=true`), Cloudflare detection, and CDP window foreground/minimize switching.
- `src/extractor.js` — Pure URL builder (`buildPerchanceUrl`), `api-06` JSON parser (`parseApi06Result`), URL filtering, scoring, and `data:image/` helpers.
- `test/extractor.test.js` — Unit tests for `src/extractor.js`.

## Features
- `generate_perchance_image` (`src/index.js`, depends on `src/browser.js`, `src/extractor.js`): Full `api-06` support (`prompt`, `negativePrompt`, `count`, `orientation`, `resolution`, `guidanceScale`, `seed`, `removeBackground`, `view`, `style`, `ethnicity*`, `breed`, `format`, `download`, `returnInlineImage`).

## Conventions
- Never write to `stdout` (`console.log`) in `src/`; `stdout` is reserved for MCP JSON-RPC frames.
- Browser launches headless (`--headless=new`, no taskbar icon) by default, reuses the initial blank tab, and automatically closes when all active generations finish; if Cloudflare is detected while headless, it automatically relaunches visibly in the foreground for manual completion.
- Env vars: `PERCHANCE_OUTPUT_DIR`, `BROWSER_CDP_URL`, `PERCHANCE_CDP_PROFILE`, `PERCHANCE_BROWSER_BIN`, `PERCHANCE_BROWSER_PROFILE`, `PERCHANCE_HEADLESS`, `PERCHANCE_MAX_IMAGE_BYTES`.

## Commands
- `npm start` — Run the MCP server over stdio.
- `npm test` — Run unit tests (`node --test`).

## Gotchas
- Perchance runs `api-06` inside `#outputIframeEl`; `format=json` returns permanent `user.uploads.dev` URLs and seeds.
- `BROWSER_CDP_URL=http://127.0.0.1:9222` auto-launches local Edge minimized if port 9222 is not already listening.
