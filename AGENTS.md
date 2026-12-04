# AGENTS.md

Notes for AI coding agents (Claude Code, Codex, Cursor and others) working on this repository.
It holds one [WhiteCanvas](https://whitecanvas-dev.github.io/WhiteCanvas-site/en/) extension or skin.
Keep this file up to date when you change how this extension is built or tested.

## What WhiteCanvas extensions are

WhiteCanvas is a desktop app (Windows) for managing videos and images. Its core is small, and features are added by extensions.

- An extension is a folder with `manifest.json` at the top. It is shipped as a `.wce` file (the folder packed as a ZIP archive).
- **This repository's root is the extension's root.** `manifest.json` is here.
- There are three kinds:

| Kind | How it runs | Reaches the app through |
|---|---|---|
| JS extension (`"type": "plugin"`, `entry.js`) | A QuickJS sandbox inside the app | `app.*` API and hooks, limited to the `permissions` in `manifest.json` |
| Native / Hybrid (`nativeEntry`) | Your own executable, talking JSON-RPC over stdin / stdout | The same `app.*` API, called from the executable. Not sandboxed |
| Skin (`"type": "skin"`) | HTML / CSS / JS in a sandboxed iframe | `api.*` only. It cannot write files or call other extensions |

## Read the documentation before writing code

Do not guess API names, hook names, payloads or manifest fields. Every `app.*` / `api.*` call and hook you use must appear in the reference.

- **[llms-develop.txt](https://whitecanvas-dev.github.io/WhiteCanvas-site/llms-develop.txt)**: every development and reference page in one text file (generated from the Japanese pages; about 300K characters). Read the parts you need: the API reference, hooks, the manifest, permissions, runtimes, skins.
- [llms.txt](https://whitecanvas-dev.github.io/WhiteCanvas-site/llms.txt): the list of pages. Change `.html` to `.md` in a page URL to read one page as Markdown.
- [WhiteCanvas-samples](https://github.com/WhiteCanvas-dev/WhiteCanvas-samples): small, complete examples (`hello-ext` for JS, `hello-native` for Hybrid, `skin-hello` for a skin).
- The official extensions each have their own public repository; see [WhiteCanvas-extensions](https://github.com/WhiteCanvas-dev/WhiteCanvas-extensions#readme) for the list.

## Rules

- **`manifest.json`**
  - `version` is semver (`1.2.0`, prereleases like `1.2.0-beta.1`). Bump it for every release.
  - Declare every permission you use in `permissions`, and every hook you listen to in `hooks`. A call without its permission is refused.
  - When you start using an API, hook or manifest field that is new in WhiteCanvas, set `minAppVersion` to the first app version that has it. Otherwise older apps install a version that cannot run.
- **Translations.** Do not hard-code text shown in the UI (menu labels, notifications, settings, panels).
  - Put strings in `locales/en.json` and `locales/ja.json` (flat keys), list them in `manifest.json` → `locales`, and read them with `app.i18n.t()` (skins: `t()` / `api.i18n.t()`).
  - Next to text in `manifest.json`, add its key: `nameKey`, `descriptionKey`, and `labelKey` for settings, search filters and options.
- **Metadata keys** that are for your own use and should not be shown to the user start with `_`.
- **Slow work in a JS hook** blocks the other hooks of this extension. Move it to a worker with `workerHooks`, or do it in native code.
- **Files.** Never move, rename or delete the user's media unless the user asked for it in the app.
- **Native code.** The app does not build anything. Build the executable yourself and put it where `nativeEntry` points (for example `bin/windows/plugin.exe`) before packing or reinstalling.
- Keep the files listed under "Never packed" below out of the extension's own folders: they are left out of the `.wce`.

## Build

You need Node.js 20.15 / 22.2 or later. No packages to install.

```bash
node .github/scripts/pack-wce.mjs .
```

This writes `<folder name>.wce` next to this folder. The same contents always produce the same file.

Never packed: `target`, `node_modules`, `.git`, `.github`, `.gitattributes`, `.gitignore`, `.wceignore`, `.wcefetch.json`, `AGENTS.md`, `CLAUDE.md`, earlier `*.wce`, and names listed in `.wceignore`.

## Release

1. Bump `version` in `manifest.json` and commit.
2. Tag that commit `v<version>` (for example `v1.2.0`) and push the tag.

`.github/workflows/release.yml` packs the `.wce` and creates the GitHub Release. It refuses a tag that does not match `manifest.json`, and never replaces a `.wce` that is already published. Ask the user before pushing a tag: a release cannot be taken back.

## Test in a running WhiteCanvas

WhiteCanvas can be driven by an agent through MCP. The user sets this up once:

1. In WhiteCanvas, **Settings → Profiles**: press **+ New profile**, check **Create as a development profile**, create it and open it (or use **Make development profile** in Settings → MCP Server). Use a library made for testing, never the user's real one.
2. **Settings → MCP Server → Developer MCP**: turn on **Enable the developer MCP**, save, and press **Copy text for AI**. The user pastes that text to you.

The text has the URL, the token, and the command that registers the MCP. In Claude Code it looks like this; run it yourself:

```bash
claude mcp add --transport http whitecanvas-dev http://127.0.0.1:38451/mcp/dev --header "Authorization: Bearer <token>"
```

The registration belongs to the folder where it is run. Decide where the extension's folder is first; if it is somewhere else, ask the user to open you in that folder and paste the text again.
A newly added MCP server may not be usable until the conversation is reopened. If so, tell the user to reopen it and continue afterwards.

Then call `get_status` first. If it does not connect, or `profile.dev` is false, stop and tell the user (the developer MCP only answers on a development profile). If `devtools.installed` is false, offer to install the DevTools extension (the user gets a window with the same logs, a database browser and the Dev Installer; you can work without it), and call `install_devtools` only if the user agrees.
If the `whitecanvas-dev` tools are not available and you have no such text, ask the user for the steps above. Do not try to reach the app another way (do not read its database or settings files directly).

### Developer MCP tools (`/mcp/dev`)

| Tool | Use it to |
|---|---|
| `get_status` | App version, the open profile (name, development mark, media count), whether writes are allowed, whether DevTools is installed, and the UI control state. Call it first |
| `install_devtools` | Install (or update) the DevTools extension from the official list. Ask the user first |
| `reinstall_extension` | Install or reinstall this folder (absolute path to the folder with `manifest.json`) and reload it. Returns warnings (unknown permissions, missing binary) and errors (JS load / start). Run it after every change |
| `list_extensions` / `get_extension` | See what is installed, and one extension's settings, storage keys and metadata count |
| `get_logs` / `clear_logs` | Read hook fires (each handler's result, error and time), `app.*` calls, console output and refused calls. Pass the previous `nextSeq` as `since_seq` to read only new entries, and `extension_id` to filter |
| `list_hooks` / `fire_hook` | See who listens to which hook, and send a hook with your own payload. Handlers run for real |
| `list_tables` / `query_db` | Read the app's SQLite database (read-only). Use `PRAGMA table_info(<table>)` for columns |
| `get_selection` / `get_media_detail` | The media the user selected in the app, and everything stored about one item |
| `set_extension_settings`, `get_storage` / `set_storage` / `delete_storage` | Change settings (the extension gets `settings-changed`) and its `app.storage` values |

Tools that change something (`install_devtools`, `reinstall_extension`, `fire_hook`, settings, storage) need **Allow writes** on in the same settings section.

### The loop

1. Edit the code (and build the native executable if there is one).
2. `reinstall_extension` with this folder. Fix every error and warning it returns.
3. `get_logs` once and remember `nextSeq`.
4. Trigger the code: `fire_hook`, or ask the user to do the action in the app (select files, use the context menu).
5. `get_logs` with `since_seq` and `extension_id`. Check the handler results, errors and console output.
6. Check what was written: `get_media_detail`, `query_db`, `get_storage`.

### Seeing and clicking the UI

The developer MCP does not show the screen. When you need to see or click the app (checking how something looks, using the context menu), **ask the user whether to set up UI control** first: it needs an app restart, and while the port is open other programs on this PC can also control the app. If the user agrees, do it yourself:

1. Ask the user to close WhiteCanvas, then start it again with remote debugging on the development profile (it opens only there). The text from **Copy text for AI** has this command with the real path and profile:

   ```powershell
   & "<path>\white-canvas.exe" --profile "<dev profile>" --dev-remote-debug=9222
   ```

2. Register a browser-automation MCP that talks to that port (one of these; the Chrome DevTools MCP is the default choice). If the new MCP is not usable until the conversation is reopened, tell the user. **Settings → MCP Server → UI control (remote debugging)** shows these commands:

   ```bash
   claude mcp add whitecanvas-ui -- cmd /c npx -y chrome-devtools-mcp@latest --browserUrl http://127.0.0.1:9222 --usageStatistics=false
   claude mcp add whitecanvas-ui -- cmd /c npx -y @playwright/mcp@latest --cdp-endpoint http://127.0.0.1:9222
   ```

Each app window is a page: the main window, and the viewer (its URL has `?viewer=1`). Skins and extension pages are iframes inside the main window. With the Playwright MCP, list the tabs once before selecting one. When you are done, tell the user they can restart the app without `--dev-remote-debug`.
