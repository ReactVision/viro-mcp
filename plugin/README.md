# ReactVision XR Builder

A plugin for Claude, ChatGPT, Codex, Cursor and Google Antigravity for building ViroReact AR and VR experiences with ReactVision's hosted MCP server. It connects your agent to `https://mcp.reactvision.xyz/viro` and adds skills that tell it how to use its tools for each kind of task.

With it, your agent can look up ViroReact components and props from the current source, find and explain example scenes, start from scene templates and samples built on viro's UI kit, use a free pack of models and images, validate the scenes it writes and check which platforms they run on, check model budgets, show your scene in Viro Live (an interactive 3D preview of your own code), render scenes in recorded AR sessions, upload your own files and generate images and 3D models into your team's library, and migrate 8th Wall projects.

## Install

In Claude Code:

```
/plugin install reactvision-xr-builder --marketplace ReactVision/viro-mcp
```

On Claude Code before 2.1.275, run `/plugin marketplace add ReactVision/viro-mcp`, then `/plugin install reactvision-xr-builder@reactvision`. In Claude on the web, Desktop or Cowork: Customize → Plugins → Add → Add marketplace, enter `ReactVision/viro-mcp`, then install ReactVision XR Builder.

In Cursor: copy this repository's `plugin` folder to `~/.cursor/plugins/local/reactvision-xr-builder`, then restart Cursor or run Developer: Reload Window. On a Teams or Enterprise plan, an admin can instead add the repository as a team marketplace (Dashboard → Plugins & MCPs → Team Marketplaces → Add Marketplace → Import from Repo, paste `https://github.com/ReactVision/viro-mcp`); members then open Customize in the sidebar, find the `reactvision-xr-builder` plugin, select Install and choose a project or user scope.

In Google Antigravity: clone this repository and run `agy plugin install ./viro-mcp/plugin`, or copy the `plugin` folder to `~/.gemini/config/plugins/reactvision-xr-builder` (all workspaces) or `.agents/plugins/reactvision-xr-builder` (one workspace).

In ChatGPT and Codex: install [ReactVision XR Builder](https://chatgpt.com/plugins/plugin_asdk_app_6af5f39a383881918c111b771eb6afc3) from the plugin directory.

In any other agent the [skills CLI](https://github.com/vercel-labs/skills) supports, install the skills without the plugin:

```
npx skills add ReactVision/viro-mcp
```

Add `--skill <name>` to install one skill. This copies the skills only, so add `https://mcp.reactvision.xyz/viro` to your agent as a remote MCP server yourself; each skill also tells your agent how.

## Skills

| Skill | Use it for |
| --- | --- |
| `getting-started` | Connecting, and general scene work: docs, examples, building, validation, renders, assets |
| `project-setup` | Installing ViroReact in an Expo or React Native app, or targeting a new platform |
| `viro-live-preview` | Showing a scene in Viro Live and keeping it in step with the code |
| `performance-review` | A slow or heavy scene, or a check before shipping |
| `viroreact-upgrade` | Moving to a newer ViroReact release |
| `native-crash-debugging` | Crashes and runtime errors on a device |
| `eighthwall-migration` | Moving an 8th Wall project to ViroReact |
| `spatial-anchors` | Content fixed to a surface, an image, a place or a GPS position, kept across sessions or shared between devices |

## Connect

The server needs a free [ReactVision Studio](https://studio.reactvision.xyz) account. The first time a tool runs, sign in through ReactVision and pick the team your usage is counted against. There is no API key.

Validation and previews do not replace testing on a physical device.

## Where your files go

Where your agent can run shell commands, the skills upload files from your machine with a `curl` command written in the skill, instead of passing them through the chat. The agent takes only the values the command needs (the address, the key and, for team assets, the content type) from a tool's result, and runs the command the skill gives even where the result also contains one:

- Viro Live previews: your project's source files, models, images and media go to `mcp.reactvision.xyz`, the server this plugin connects to. Dot files such as `.env`, key files, dependencies and build output are left out, and the preview keeps only the files your scenes import.
- 8th Wall migrations and code environment renders: the export zip or the code bundle goes to a signed upload link on ReactVision Studio's storage, which belongs to the same ReactVision account and team.
- Team asset uploads, only when you ask for one: the file goes to a signed upload link on ReactVision Studio's storage and becomes an asset in your team's library, readable by anyone with its URL.

The skills send nothing to any other service.

## Links

- Website: https://www.reactvision.xyz/mcp
- Support: https://www.reactvision.xyz/contact
- Privacy policy: https://www.reactvision.xyz/policies/privacy-policy/
- Terms of service: https://www.reactvision.xyz/policies/terms-of-service/
