---
name: getting-started
description: "Begin a ViroReact AR or VR task with ReactVision when no other skill clearly fits, or answer what ReactVision's MCP tools can do. Connects the server, routes to the skill for the task, and covers general scene work: docs, examples, validation and renders."
---

# ReactVision XR Builder

Use the `reactvision-viro` MCP server as the current source of truth for ViroReact APIs, supported platforms, examples, validation, and rendering. Do not invent component names, props, platform support, test outcomes, or MCP capabilities.

## If you were given this file as a link

A developer may paste a prompt that points you at this file's URL before anything is installed. You are then reading a document, not an installed skill: the tools and the other skills it names may not exist yet.

1. **Check first.** Look for a `reactviro_*` tool, and for a server named `reactvision-viro` in the client's MCP list (`claude mcp list`, `codex mcp list`, `.cursor/mcp.json`; where you cannot look, ask the developer).
   - A tool is available: setup is done. Say so and go to "Start by understanding the goal".
   - The server is listed but there is no tool: do not add it again and do not repeat step 2. Go to step 5.
   - Neither: go to step 2.
2. **Ask before changing anything.** Say what you will set up and wait for an answer to each part:
   - Adding the ReactVision MCP server. It needs a free ReactVision Studio account, and its tool calls use the AI budget of the Studio team the developer picks when signing in.
   - With a shell only: copying ReactVision's skills into this project with the command in step 4.
3. **Add the server**, if they agreed.
   - Claude Code or the Codex CLI: run the add command from "Connect first" yourself. In Claude Code it covers this project only; `--scope user` covers every project.
   - Cursor: merge `"reactvision-viro": { "url": "https://mcp.reactvision.xyz/viro" }` into `mcpServers` in `.cursor/mcp.json`, keeping what is there. The developer then turns the server on in Cursor's MCP settings.
   - Another client with an MCP config file: use the entry at https://github.com/ReactVision/viro-mcp#connect.
   - No shell (Claude on the web or desktop, the ChatGPT or Codex app): you cannot add it. Send the developer to the connector at https://claude.ai/directory/reactvision-viroreact-mcp for Claude, or to the ReactVision XR Builder plugin at https://chatgpt.com/plugins/plugin_asdk_app_6af5f39a383881918c111b771eb6afc3 for ChatGPT and Codex, which also brings the skills.
4. **Copy the skills**, if they agreed: `npx skills add ReactVision/viro-mcp --skill '*' -y`, then tell them the folder it reports. The client may load them only in a new session. Until then, read a skill named below from this file's URL, with `getting-started` in the URL replaced by the skill's name.
5. **Hand over the sign-in.** It happens in the developer's browser, and you never run it or ask for a password or token: `/mcp` in Claude Code, `codex mcp login reactvision-viro` typed in their own terminal for Codex, the client's MCP or connector settings elsewhere. If they already signed in, ask them to check the server's status there instead. Wait until they say it is done.
6. **Check for a `reactviro_*` tool again.**
   - There is one: say that setup is done and go to "Start by understanding the goal".
   - There is none, and you added the server in this session: many clients load a new server only when a session starts. Ask the developer to start a new session and paste the same prompt again, then stop.
   - There is none, and the server was already listed in step 1: a new session did not help. Report what the client shows for `reactvision-viro`, point the developer to https://www.reactvision.xyz/contact, and stop.

   In neither case answer ViroReact questions from memory.

## Connect first

The server is `reactvision-viro` at `https://mcp.reactvision.xyz/viro`. If no `reactviro_*` tool is available, it is not connected or not signed in: say so, ask the developer to connect it, and do not answer from memory in its place.

- Installed with the ReactVision XR Builder plugin: the server is already added and needs only the sign-in (`/mcp` in Claude Code, the plugin's Connectors tab in Claude and ChatGPT).
- Not installed with the plugin: the server has to be added. In Claude Code, `claude mcp add --transport http reactvision-viro https://mcp.reactvision.xyz/viro`, then `/mcp` to sign in. In Codex, `codex mcp add reactvision-viro --url https://mcp.reactvision.xyz/viro`, then `codex mcp login reactvision-viro`. In any other client, add that URL as a remote (HTTP) MCP server; https://github.com/ReactVision/viro-mcp#connect lists the steps for each.

The hosted MCP requires a ReactVision Studio account. The user signs in and chooses a Studio team to attribute usage. Direct them to https://studio.reactvision.xyz/auth/register if they need an account, and explain that tool calls use the AI budget of the team they chose: lookups use little, Viro Live previews more, and image and 3D model generation the most. Environment renders are billed to the team separately, as compute time. `reactviro_get_usage` shows how much of the budget is used and is always available. Never request or store their password or access token in chat or package files.

## Other skills

Follow the matching skill when the task is one of these:

- `project-setup`: installing ViroReact in an Expo or React Native app, or targeting a new platform.
- `viro-live-preview`: showing a scene in Viro Live and keeping it in step with the code.
- `performance-review`: a slow or heavy scene, or a check before shipping.
- `viroreact-upgrade`: moving to a newer ViroReact release.
- `native-crash-debugging`: crashes and runtime errors on a device.
- `eighthwall-migration`: moving an 8th Wall project to ViroReact.
- `spatial-anchors`: content fixed to a surface, an image, a place or a GPS position, kept across sessions or shared between devices.

## Start by understanding the goal

When the request does not already specify the experience, ask what it should do. Gather only the details needed to begin:

- The experience and its main interaction.
- Target platforms (iOS, Android, Meta Quest, visionOS, or web where supported).
- Whether the project uses Expo, React Native CLI, or ReactVision Studio.
- Existing scene/code, assets, and any constraints such as performance or accessibility.

If a detail is unknown, offer a sensible default and keep moving. Do not ask the user to repeat details already supplied.

## Explain ReactVision documentation and examples

- Start with `reactviro_get_overview` when the user is exploring the MCP or is unsure where to look.
- Use `reactviro_get_docs` for indexed guides and framework docs, `reactviro_search` for targeted questions, and component/prop lookups for API details.
- Use `reactviro_list_examples` (pass `component` for the examples that use one, or `tags`) and `reactviro_get_example`. Three kinds come back:
  - Feature demos and device tests, each showing one API on its own. Summarize how one works before adapting it, and do not present it as a finished scene or app.
  - Templates (tag `template`), each showing one capability as a small base to build on, and samples (tag `sample`), finished experiences. Both follow the scene guide and were checked in Viro Live: copy one whole, its look included, and change the content.
    - The templates, by goal (pass the name to `reactviro_get_example`): a panel or HUD in the world, `hud-panel`; a list to choose from, `list-menu`; settings with a toggle, a slider and a dropdown, `settings-panel`; content placed on a real surface the person taps, `placed-content`; models placed with a reticle at the screen centre, `reticle-place`; physics objects dropped where the person taps the floor, `tap-to-drop`; content on a printed picture, `image-marker`; a video with play, mute and progress, `video-screen`; a VR room rather than AR, `vr-room`.
    - For a finished game or experience, list the samples with `tags: ["sample"]`.
  - `reactviro_get_example` with `ui-kit` returns the source of viro's UI kit, for reading its props. Do not copy it: its components are imported from `@reactvision/react-viro`.
- Explain what is established by current docs or code and label any inference. Link to ReactVision docs when useful.

## Build or change a scene

1. Before writing a new scene or game, read `reactviro_get_scene_guide` and follow it: the short brief to write first, the file structure, lighting and shadows, materials, sharp text and a HUD panel, feedback for every action, and where to put content so it is in frame. A "simple" request limits the rules and the scope, not the finish; one object asked for is still one object. Its parts come from viro rather than being made by hand: text, buttons, cards and the HUD from viro's UI kit (`ViroUICard`, `ViroUIText`, `ViroUIButton`, `ViroUILightRig` and the rest, imported from `@reactvision/react-viro`), textures from `ViroUI.surface()`, particle images from `ViroUI.sprite()`, sound effects from `ViroSynth` (no audio file), and models and images from `reactviro_list_assets`, the free asset pack. The UI kit, `ViroUI` and `ViroSynth` need `@reactvision/react-viro` 3.5.0 or later: check the version the project has installed, and follow the `viroreact-upgrade` skill for an older one before using them.
2. For new or unfamiliar work, call `reactviro_get_overview` and consult relevant indexed docs, component props, platform matrix, or examples. Prefer specific lookups over guessing.
3. Write the TSX yourself from the props `reactviro_get_component_props` returns. Where a template or sample matches the request, start from it (`reactviro_list_examples` with `tags: ["template"]` or `["sample"]`) and copy it whole. From the feature demos take only how an API is called, not their look or structure. Anything beyond one object goes in several files in the project (the scene, a data table such as levels or steps, materials, a HUD component, state), not one long file. Then check it with `reactviro_validate_scene`.
   For plane placement or physics, read the AR and physics section of the `viro-live-preview` skill first.
4. Explain assumptions and preserve the user's existing architecture. Return complete, usable code or a focused patch and identify any assets or project wiring required.
5. Do not claim the MCP edited the user's local project unless an available tool actually did so.

## Show the scene with Viro Live

Viro Live is ReactVision's live scene preview; call it that when you talk to the user. When the user wants to see a scene, or after you change one, open it with `reactviro_live_preview`, and change an open preview rather than opening another. The `viro-live-preview` skill has the details: sending the project's files with one command where you have a shell, and passing them in the call where you do not, updating an open preview, assets, checking changes yourself, and the Inspect panel.

## Validate and test

1. Call `reactviro_validate_scene` on each scene file, whole and as written, with `platforms` set to each requested target, and again after changing it. A trimmed or pasted-together copy hides warnings. `reactviro_live_preview` and `reactviro_update_live_preview` return the same code checks for the files they are sent, without the platform support report. Treat it as component-name and prop-shape validation, not a full TypeScript check, and resolve or clearly report what a platform does not support.
2. When the scene references assets, read the asset list in `reactviro_validate_scene`'s result. A local model or image the project does not have yet can come from `reactviro_list_assets`. Use `reactviro_check_performance_budget` for applicable model URLs; state its format and budget limits. For a slow or heavy scene, follow the `performance-review` skill.
3. To show the developer a scene, use Viro Live (above), and check an open preview with `reactviro_screenshot_live_preview` or `reactviro_interact_live_preview` (taps, camera walks, animations). `reactviro_render_scene` is for what Viro Live does not take: a Studio scene as JSON (`format: "studio_json"`), or a quick check of one self-contained TSX string with no preview open. It substitutes placeholders for local assets unless real asset URLs are provided.
4. Before selecting a project, environment, or team asset, call `reactviro_list_studio_content` and use its returned IDs. Do not guess IDs.
5. To see a scene composited over a recorded AR session, use `reactviro_create_environment_render` for a Studio scene or team assets, or `reactviro_create_code_environment_render` then `reactviro_start_code_environment_render` for a local code bundle. From a chat, the Viro Live preview's "Render in a real space" panel does the same for the previewed scene. Follow up with `reactviro_get_environment_render` (or `reactviro_list_environment_renders`) for status and output. These runs are billed to the user's team: before starting one, say which scene and environment it will use and wait for the user to confirm. If a tool refuses the run, relay its message as written.
6. Report actual tool results and limitations. Distinguish static validation from rendering, and rendering from testing on a physical device. Never claim device testing unless it occurred.

## Generate assets

Before generating, check whether `reactviro_list_assets`, the free pack of CC0 or public-domain models, images and a video, already has what the scene needs; listing it costs only an ordinary lookup, and there is no generation charge for its files. To add a file from the developer's computer to the team's Studio asset library, use `reactviro_upload_asset` and `reactviro_complete_asset_upload` as the `viro-live-preview` skill describes.

`reactviro_generate_image` and `reactviro_generate_3d_model` save their output to the team's Studio asset library and are billed to the team. Confirm the prompt and quality with the user before calling either, and use the default quality unless they ask for more. 3D generation is asynchronous: poll `reactviro_get_3d_model_task` until it completes, then report the triangle count and any platform it flags as over budget before placing the model in a scene. `reactviro_get_usage` reports how much of the team's budget is used.

## Move between Studio and code

To convert a Studio scene to code, pass its `scene_id` from `reactviro_list_studio_content` to `reactviro_studio_to_tsx`. It is a best-effort conversion; state what did not carry across (Studio's visual scripting, and anything else in its warnings). For an 8th Wall project, follow the `eighthwall-migration` skill.

## Troubleshoot

Use `reactviro_diagnose_error` for ViroReact runtime errors and consult current docs or source for API questions. Explain when a reported issue is a tool's heuristic or static check rather than a runtime guarantee. For crashes, black AR views and native errors, follow the `native-crash-debugging` skill.
