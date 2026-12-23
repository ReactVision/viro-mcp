<p align="center">
  <a href="https://www.reactvision.xyz/">
    <img src="https://avatars.githubusercontent.com/u/74572641?s=200&v=4" alt="ReactVision logo" width="120px" height="120px">
  </a>
</p>

<p align="center">
  <a href="https://github.com/ReactVision/viro-mcp/actions/workflows/ci.yml">
    <img src="https://github.com/ReactVision/viro-mcp/actions/workflows/ci.yml/badge.svg" alt="CI">
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-Elastic--2.0-blue" alt="Elastic License 2.0">
  </a>
  <a href="https://discord.gg/A6TaFNqwVc">
    <img src="https://img.shields.io/discord/774471080713781259?label=Discord" alt="Discord">
  </a>
</p>

# ViroReact MCP Server, By ReactVision

The ViroReact MCP server gives your coding agent structured, source-level knowledge of [ViroReact](https://github.com/ReactVision/viro) (`@reactvision/react-viro`), the most widely used open-source library for building AR and VR experiences with React Native. Think of it as a living guide to ViroReact, always current, that plugs straight into the tools you already use.

Connect it to Claude, ChatGPT, Codex, Cursor or any other MCP client, and your agent can look up every component's props and events, find working example scenes, validate the scenes it writes, check what runs on which platform, and diagnose errors against known issues. No hunting through docs, no guesswork.

This repository holds the server's knowledge layer: the indexer and the read-only knowledge tools, which you can read, run locally and contribute to. You don't need it to use the server; connect to the hosted one below.

## Connect

The server is hosted at:

```
https://mcp.reactvision.xyz/viro
```

There is no API key. Add the URL as a remote (HTTP) MCP server, then click **Authenticate**: you'll be sent to ReactVision to sign in and pick the team the usage is billed to. A free [ReactVision Studio](https://studio.reactvision.xyz) account is enough.

| Client                         | How                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| Claude (web, Desktop, Cowork)  | Settings → Connectors → Add custom connector → paste the URL                       |
| Claude Code                    | `claude mcp add --transport http reactvision-viro https://mcp.reactvision.xyz/viro` |
| ChatGPT                        | Add a custom app/connector with the URL and OAuth authentication                   |
| Codex CLI                      | `codex mcp add reactvision-viro --url https://mcp.reactvision.xyz/viro`            |
| Cursor, VS Code, others        | Add a remote/HTTP MCP server with the URL; the client opens the browser to sign in |

Config-file clients take the same URL:

```json
{
  "mcpServers": {
    "reactvision-viro": {
      "type": "http",
      "url": "https://mcp.reactvision.xyz/viro"
    }
  }
}
```

Full setup guide: <https://viro-community.readme.io/docs/viroreact-mcp-server>

### Or paste this to your agent

Your agent can do the setup with you. Paste this into Claude Code, Codex, Cursor or another coding agent:

```
Set up ReactVision in this project: read https://raw.githubusercontent.com/ReactVision/viro-mcp/main/plugin/skills/getting-started/SKILL.md and follow it.
```

It asks before it adds anything, connects the server, tells you when to sign in, and offers the skills below. In a chat client without a shell it sends you to the connector or plugin instead.

### Plugin for Claude, ChatGPT, Codex, Cursor and Antigravity

The `reactvision-xr-builder` plugin in [`plugin/`](./plugin) connects the same server and adds skills that tell your agent how to use its tools for each task: getting started, project setup, Viro Live previews, performance reviews, ViroReact upgrades, crash debugging, 8th Wall migration and spatial anchors.

In Claude Code:

```
/plugin install reactvision-xr-builder --marketplace ReactVision/viro-mcp
```

On Claude Code before 2.1.275, run `/plugin marketplace add ReactVision/viro-mcp`, then `/plugin install reactvision-xr-builder@reactvision`.

In Claude on the web, Desktop or Cowork: Customize → Plugins → Add → Add marketplace, enter `ReactVision/viro-mcp`, then install ReactVision XR Builder. Its Connectors tab then asks you to connect the server and sign in.

In Cursor: copy this repository's `plugin` folder to `~/.cursor/plugins/local/reactvision-xr-builder`, then restart Cursor or run Developer: Reload Window. On a Teams or Enterprise plan, an admin can instead add the repository as a team marketplace (Dashboard → Plugins & MCPs → Team Marketplaces → Add Marketplace → Import from Repo, paste `https://github.com/ReactVision/viro-mcp`); members then open Customize in the sidebar, find the `reactvision-xr-builder` plugin, select Install and choose a project or user scope.

In Google Antigravity: clone this repository and run `agy plugin install ./viro-mcp/plugin`, or copy the `plugin` folder to `~/.gemini/config/plugins/reactvision-xr-builder` (all workspaces) or `.agents/plugins/reactvision-xr-builder` (one workspace).

In ChatGPT and Codex: install [ReactVision XR Builder](https://chatgpt.com/plugins/plugin_asdk_app_6af5f39a383881918c111b771eb6afc3) from the plugin directory.

#### Skills only

In any other agent the [skills CLI](https://github.com/vercel-labs/skills) supports, install the skills without the plugin:

```
npx skills add ReactVision/viro-mcp
```

Add `--skill <name>` to install one skill. This copies the skills only, so connect the server as in [Connect](#connect); each skill also tells your agent how.

#### Releasing the plugin

Each host has its own manifest in `plugin/`: `.claude-plugin/`, `.cursor-plugin/`, `.antigravity-plugin/` (its server config is `plugin/mcp_config.json`) and `.openai-plugin/` (ChatGPT and Codex). They share `skills/` and `assets/`. To release a version:

1. Set the same `version` in all four manifests. `npm run plugin:check` (also run in CI) fails when their name, version, description or server URL differ.
2. In `plugin/.openai-plugin/plugin.json`, update `extensions.com.openai.publication.release_notes`, and the review test cases if the tools they name changed.
3. Run `npm run plugin:chatgpt` and upload `dist/plugins/reactvision-xr-builder-<version>-chatgpt.zip` at <https://platform.openai.com/plugins>. Claude, Cursor and Antigravity install from this repository, so they need no build.

## Features

Every tool is prefixed `reactviro_`. The tools below are all in this repository; they are read-only and answer from a knowledge base built from the ViroReact source.

**Components and API**

- `list_components`, `get_component`: the component catalog, with forgiving name lookup (`"Box"` finds `ViroBox`). `list_components` with `props: true` gives every component's prop and event names and the keys `ViroMaterials` and `ViroAnimations` take: the whole API by name in one result
- `get_component_props`, `list_props`: props and event signatures extracted from the TypeScript source, including JSDoc and `@since`. `get_component_props` and `get_component` also show a component's known traps, and `get_component_props` its doc comment, with any required setup in full
- `get_platform_matrix`: what works on iOS, Android, Meta Quest and visionOS
- `changelog_since`: what changed since a version. The lighting model, physics body type, animation easing and shader modifier catalogs are docs read with `get_docs`

**Search and source**

- `search`, `list_files`, `get_file`, `get_docs`: hybrid full-text and semantic search over components, docs and examples
- `get_overview`, `find_symbol`, `find_native_bridge`: find your way around the codebase
- `list_examples`, `get_example`: feature demos from the ViroReact showcase app, plus viro's scene templates and samples built on its UI kit (`get_example` with `"ui-kit"` returns the kit's source), filterable by the component they use and by tags read from the APIs they call

**Scenes**

- `validate_scene`: lint TSX against the extracted prop schemas and value types, flag imports, `ViroMaterials` keys and `ViroAnimations` properties ViroReact does not have and children a native bridge refuses, warn about common AR and physics mistakes (an unwired `ViroARPlaneSelector`, text too small, blurry or clipped, untextured surfaces, thin or scaled colliders, a constant `velocity`), report what the target platforms do not support, and list the assets it needs
- `diagnose_error`: match an error or stack trace against curated known issues

**Only on the hosted server**

The hosted server adds tools that run on ReactVision's infrastructure and aren't part of this repository: Viro Live previews of your own code, rendering a scene to screenshots, rendering a clip of a scene inside a recorded AR session and analysing such recordings, checking a 3D model against performance budgets, a free pack of CC0 or public-domain models, images and a video (`list_assets`), listing your Studio content, uploading a file from your machine into your Studio library (`upload_asset`, `complete_asset_upload`), generating images and 3D models into that library, converting Studio, Unity and HoloLens scenes and 8th Wall projects, and checking your team's usage. Its `get_scene_guide` says what a finished scene has. Your client lists them once connected.

## Authentication and usage

The hosted server uses OAuth 2.1 ("Sign in with ReactVision"). A request without a token gets a `401` pointing at [`/.well-known/oauth-protected-resource`](https://mcp.reactvision.xyz/.well-known/oauth-protected-resource), the client runs OAuth with PKCE, and you pick the team to bill on ReactVision's consent screen. The server never writes your token to disk; a Viro Live preview keeps it in memory while the preview lasts, so its page can start renders and load your team's scans and recordings. Tool calls are metered against that team's plan; ask your agent to call `reactviro_get_usage`, which is free, to see what's left.

## Running it locally

Requires Node 22.12 or later.

```bash
npm install
npm run index            # build knowledge/reactviro.db from a local ViroWorkspace
npm run dev              # http://127.0.0.1:3000/viro
```

The indexer reads a `ViroWorkspace` checkout containing [`viro`](https://github.com/ReactVision/viro) and, if present, its `docs`, `showcase`, `react-viro-onnx`, `react-viro-face-tracking`, `visionos-template`, `react-native-visionos`, `virocore` and `viro-web-renderer` siblings (from the last two only the release notes); anything missing is skipped. By default it looks two directories above the working directory, so clone this repository into `ViroWorkspace/`, or set `PROJECT_DIR` to the folder that contains `ViroWorkspace`. Component props and events are extracted with the TypeScript compiler API at index time, not at query time. `validate_scene` uses the same compiler to parse the TSX you send it.

`list_examples`, `get_example` and `validate_scene` also read `vendor/examples`, which is not committed: viro's scene templates and samples (`examples/scenes`) and its UI kit (`components/UI`), copied with viro's `LICENSE`. Run `npm run vendor:examples` to write it from the viro checkout beside this repository (`VIRO_DIR` to name another). Without it the examples tools list the indexed showcase examples only, and the tests that need it are skipped.

The local server has no authentication and no metering, and binds to `127.0.0.1`. Point any MCP client at `http://127.0.0.1:3000/viro`. Every variable is documented in [`.env.example`](.env.example).

```bash
npm test                 # vitest
npm run typecheck
npm run build && npm start
```

### Layout

- `config.ts`: what gets indexed, and the tool prefix. Change indexing behaviour here, not in the indexer.
- `indexer/`: walks the source, extracts the API surface, writes SQLite + FTS5 (plus embeddings when `AI_GATEWAY_URL` and `AI_GATEWAY_KEY` are set).
- `src/tools/`: one module per tool group; `custom.ts` wires them up, except the generic `files.ts`, which `src/index.ts` registers.
- `data/`: curated knowledge edited by hand (platform matrix, component features, known issues, AR domain reference). No re-index needed after editing.
- `vendor/examples/` (not committed): viro's templates, samples and UI kit, written by `npm run vendor:examples`. Edit them in viro, not here.

### Contributing

Issues and pull requests are welcome. A new tool goes in `src/tools/<group>.ts`, takes its name from `` `${config.toolPrefix}_…` ``, uses a `.strict()` Zod schema, and is registered in `custom.ts` with read-only annotations. Fixes to `data/*.json` are especially useful: a wrong cell in the platform matrix, or a known issue that `diagnose_error` should recognise.

## Security

Please report vulnerabilities privately, as described in [`SECURITY.md`](SECURITY.md), rather than in a public issue.

## Community

Discord is the best place to find the team and other developers building with ViroReact:

<a href="https://discord.gg/A6TaFNqwVc">
  <img src="https://discordapp.com/api/guilds/774471080713781259/widget.png?style=banner2" />
</a>

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Enterprise Support and Partners

For teams adopting XR at scale, the ReactVision team works directly with you on architecture, migrations from 8th Wall or Unity, performance audits, and shipping production experiences. <https://reactvision.xyz/contact>

For independent agencies and consultants vetted by the ReactVision team: <https://reactvision.xyz/partners>

## Find Out More

- Website: <https://reactvision.xyz>
- ViroReact: <https://github.com/ReactVision/viro>
- ViroReact docs: <https://viro-community.readme.io/docs/overview>
- ReactVision Studio: <https://studio.reactvision.xyz>
- Blog: <https://updates.reactvision.xyz>

---

Licensed under the [Elastic License 2.0](LICENSE): you may read, modify and run this code, but not offer it to others as a hosted or managed service. © ReactVision, Inc.

ViroReact itself is MIT licensed and free forever: <https://github.com/ReactVision/viro>
