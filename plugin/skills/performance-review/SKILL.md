---
name: performance-review
description: Find why a ViroReact scene is slow or heavy (models, textures, draw calls, lights) and fix it, using the ReactVision MCP's budget checks and Viro Live's Inspect figures.
---

# ViroReact performance review

Use this when a scene stutters, loads slowly, runs hot, crashes on a low-end device or on Meta Quest, or when the developer wants a scene checked before shipping. Measure first, then change the biggest cost, then measure again.

## If the ReactVision tools are missing

This skill works through the `reactvision-viro` MCP server at `https://mcp.reactvision.xyz/viro`. If no `reactviro_*` tool is available, it is not connected or not signed in: say so, ask the developer to connect it, and do not answer from memory in its place.

- Installed with the ReactVision XR Builder plugin: the server is already added and needs only the sign-in (`/mcp` in Claude Code, the plugin's Connectors tab in Claude and ChatGPT).
- Installed as a skill alone: the developer adds the server. In Claude Code, `claude mcp add --transport http reactvision-viro https://mcp.reactvision.xyz/viro`, then `/mcp` to sign in. In Codex, `codex mcp add reactvision-viro --url https://mcp.reactvision.xyz/viro`, then `codex mcp login reactvision-viro`. In any other client, add that URL as a remote (HTTP) MCP server; https://github.com/ReactVision/viro-mcp#connect lists the steps for each. Signing in needs a free ReactVision Studio account and no API key.

## Gather the numbers

1. Ask which platforms the scene targets. Meta Quest has the tightest budgets.
2. Call `reactviro_validate_scene` on each scene file, whole and as written. Its result lists the scene's models, textures and sounds, local and remote.
3. Call `reactviro_check_performance_budget` with the remote GLB, glTF and OBJ URLs (up to 10 a call) and the target platforms (`quest`, `mobile-ar`, `visionos`, `web`). It reports the triangles drawn and each texture's download size, pixel size and estimated GPU memory against rough per-platform budgets.
   - Textures in separate files (a glTF's external images, an OBJ's `.mtl`) are not fetched. Those checks come back as unknown, not as a pass: say which ones were not measured. FBX and VRX cannot be measured.
   - Its budgets are rough guidance: "within budget" means no obvious problem, "over budget" means worth a look. Say so when you report them.
4. Open the scene in Viro Live (`reactviro_live_preview`) and ask the developer to open Inspect. It shows the frame rate, draw calls, triangles and texture memory of the last frame, each model's triangles against the budgets, and the parts inside a selected model with their triangle counts. Ask them for the figures; you are not sent them, except for a model they select.
5. The preview's frame rate is the browser's, not the device's. Use it to compare before and after a change, not as the device's number.

## Common costs and what to do

- **Too many triangles** in a model: reduce it in the modelling tool or with a glTF optimiser, or use a lower-detail version for the target. The part list in Inspect shows which part carries the triangles.
- **Large textures**: a 4096 px texture costs about 16 times a 1024 px one. The GPU holds it decoded, so a 1 MB JPEG at 2048 px takes about 21 MB; go by the budget check's GPU memory, not the file size. Resize textures to what the object's size on screen needs.
- **Many draw calls**: each mesh and material is at least one. Merge static meshes that share a material, and reuse materials instead of near-duplicates.
- **Lights and shadows**: each shadow-casting light adds a render pass. Keep shadows to the lights that need them.
- **Meta Quest**: check the scene against `reactviro_get_platform_matrix` and the Quest setup doc (`reactviro_get_docs` with `QUEST_SETUP`) before tuning, since some effects behave differently there.
- **Off-screen or hidden content** still loads. Load models when they are needed, not all at scene start.

Look up any prop or component you recommend with `reactviro_get_component_props` or `reactviro_search`; do not suggest a prop the tools do not show.

## Check the change

After each change, update the open preview as the `viro-live-preview` skill describes, ask the developer for the new Inspect figures, and rerun `reactviro_check_performance_budget` for a changed model. Report the before and after numbers.

## Report honestly

Say which numbers came from the budget check, which from the preview, and that neither is a measurement on the device. Recommend profiling on the target device before shipping; never claim device performance that was not measured.
