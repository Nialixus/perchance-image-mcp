# perchance-image-mcp

A local `stdio` [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for generating AI images via [`https://perchance.org/api-06`](https://perchance.org/api-06) using a real local browser (Edge/Chrome/Chromium).

## Features

- **Full `api-06` support**: `prompt`, `negativePrompt`, `count` (1–20 batch), `orientation` / `resolution`, `guidanceScale`, `seed`, `removeBackground` (transparent PNG), camera `view`, `style` presets, `ethnicity*`, and `breed`.
- **Permanent hosted URLs & seeds**: Uses `format=json` by default to return permanent `user.uploads.dev` URLs and seeds alongside downloaded local files.
- **Inline MCP image previews**: Returns generated images inline (enabled by default for single-image calls) so your AI client can inspect the result immediately.
- **Silent background + Cloudflare auto-foreground**: Launches your local browser minimized (`--start-minimized`) so it never steals focus or pops up over your work, reuses a single tab, and closes the browser automatically when finished. If Cloudflare security verification ever stalls, it automatically brings the window to the foreground so you can complete it, then minimizes again once cleared. (Set `PERCHANCE_HEADLESS=true` to try fully invisible `--headless=new`.)
- **Auto-launching CDP**: Point `BROWSER_CDP_URL` at `http://127.0.0.1:9222` and the server will automatically connect to an existing debug browser or spawn local Edge/Chrome with a dedicated profile if it isn't running yet.

## Requirements

- **Node.js 20+**
- **Windows, macOS, or Linux**
- Local **Microsoft Edge** or **Google Chrome** (recommended via `BROWSER_CDP_URL`), or Playwright Chromium
- An MCP client supporting local `stdio` servers (Antigravity, Claude Desktop, Cursor, etc.)

## Install

```bash
git clone https://github.com/Nialixus/perchance-image-mcp.git
cd perchance-image-mcp
npm install
```

If you plan to run without `BROWSER_CDP_URL` (using Playwright's bundled Chromium instead of your installed Edge/Chrome):

```bash
npx playwright install chromium
```

Verify everything is working:

```bash
npm test
```

## MCP Client Configuration

Add `perchance` to your MCP client's `mcp_config.json` (replace `/path/to/perchance-image-mcp` with the absolute path where you cloned this repo):

### Recommended (auto-launches local Edge/Chrome minimized via CDP)

```json
{
  "mcpServers": {
    "perchance": {
      "command": "node",
      "args": ["/path/to/perchance-image-mcp/src/index.js"],
      "env": {
        "BROWSER_CDP_URL": "http://127.0.0.1:9222",
        "PERCHANCE_OUTPUT_DIR": "/path/to/Pictures/Perchance"
      }
    }
  }
}
```

On Windows, use forward slashes in JSON paths (e.g. `C:/Users/YOU/Projects/perchance-image-mcp/src/index.js`).

> **Why CDP with local Edge/Chrome?** Using your installed Edge/Chrome binary with a dedicated profile (`PerchanceMCPEdge`) persists cookies cleanly and avoids most automated-browser Cloudflare prompts. If port `9222` isn't already open, the server automatically launches Edge/Chrome minimized on that port.

### Alternative (Playwright bundled Chromium)

Omit `BROWSER_CDP_URL` to launch a dedicated Chromium profile at `~/.perchance-mcp-browser`:

```json
{
  "mcpServers": {
    "perchance": {
      "command": "node",
      "args": ["/path/to/perchance-image-mcp/src/index.js"],
      "env": {
        "PERCHANCE_OUTPUT_DIR": "/path/to/Pictures/Perchance"
      }
    }
  }
}
```

## Tool: `generate_perchance_image`

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `prompt` | `string` (required) | — | Image-generation prompt (1–8000 chars) |
| `negativePrompt` | `string` | — | Things to avoid in the image |
| `count` | `integer` (1–20) | `1` | Number of images to generate in one batch |
| `orientation` | `"square" \| "portrait" \| "landscape"` | — | Shorthand for `768x768`, `512x768`, `768x512` |
| `resolution` | `"512x512" \| "512x768" \| "768x512" \| "768x768" \| "1024x1024" \| "1024x768" \| "768x1024"` | `"768x512"` | Explicit dimensions (overrides `orientation` if both set) |
| `guidanceScale` | `number` (1–30) | — | Prompt adherence (default `7`; `6` for V4; `9–12` for rear views) |
| `seed` | `integer` | random | Base seed for reproducible composition (`seed + i - 1` for batches) |
| `removeBackground` | `boolean` | `false` | Return transparent-background output |
| `view` | `"auto" \| "back" \| "front" \| "side" \| "averted"` | `"auto"` | Camera angle control |
| `style` | `"none" \| "ultra-raw skin" \| "ultra-raw skin v3" \| "ultra-raw skin v4" \| "ultra-raw skin v1"` | `"none"` | Built-in `api-06` style preset |
| `ethnicity` | `enum` | `"any"` | Optional ethnicity guidance (woman/girl subject) |
| `ethnicityFemale2` | `enum` | `"any"` | Optional ethnicity for second woman in two-woman prompts |
| `ethnicityMale` | `enum` | `"any"` | Optional ethnicity guidance (man/boy subject) |
| `breed` | `enum` | `"auto"` | Big dog breed override when prompt mentions a dog |
| `saveTitle` / `saveDescription` | `string` | — | Optional hosted metadata |
| `format` | `"json" \| "html" \| "redirect"` | `"json"` | API response mode (`json` returns permanent URLs and seeds) |
| `timeoutSeconds` | `integer` (15–600) | `180` | Wait timeout in seconds |
| `outputDir` | `string` | `PERCHANCE_OUTPUT_DIR` | Override output directory for this call |
| `filename` | `string` | `"perchance"` | Filename prefix for saved image(s) |
| `download` | `boolean` | `true` | Save image(s) locally (set `false` for hosted URLs only) |
| `returnInlineImage` | `boolean` | `true` (`count=1`), `false` (batch) | Include image inline in the MCP response |

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PERCHANCE_OUTPUT_DIR` | `~/Pictures/Perchance` | Default directory for downloaded images |
| `BROWSER_CDP_URL` | *(unset)* | Local CDP endpoint (e.g. `http://127.0.0.1:9222`); auto-launches Edge/Chrome if not listening |
| `PERCHANCE_BROWSER_BIN` | auto-detected | Explicit path to Edge/Chrome executable for CDP auto-launch |
| `PERCHANCE_CDP_PROFILE` | `%LOCALAPPDATA%/PerchanceMCPEdge` (Win) or `~/.perchance-mcp-edge` | Dedicated browser profile directory for CDP mode |
| `PERCHANCE_BROWSER_PROFILE` | `~/.perchance-mcp-browser` | Persistent profile directory when not using CDP |
| `PERCHANCE_HEADLESS` | `false` | Runs minimized (`--start-minimized`) by default so Cloudflare passes in the background without stealing focus. Set `"true"` for invisible `--headless=new` (auto-relaunches visibly if Cloudflare blocks) |
| `PERCHANCE_MAX_IMAGE_BYTES` | `31457280` (30 MB) | Maximum allowed download size per image |

## Notes & Troubleshooting

- **Do not expose port `9222` to your network**; keep `BROWSER_CDP_URL` bound to `127.0.0.1`.
- **Cloudflare verification**: If Cloudflare challenges your browser, the window automatically comes to the foreground so you can complete it once, then minimizes back to the background.
- **Stdio safety**: Never add `console.log()` calls to `src/`; `stdout` is reserved for MCP JSON-RPC frames.

## License

[MIT](LICENSE)
