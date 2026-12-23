---
name: spatial-anchors
description: "Fix ViroReact AR content to the real world so it stays in place, comes back in a later session or is shared between devices. Choose between plane, image, cloud, geospatial and VPS anchors and co-location, then build it from the ReactVision MCP's docs and examples."
---

# Spatial anchors in ViroReact

Use this when content has to stay at a real-world spot: on a surface, on a printed image, at the same place in a later session, at a GPS position, or in the same place for several devices. Anchor APIs change between releases, so take every name and signature from the `reactvision-viro` MCP tools, not from memory.

## If the ReactVision tools are missing

This skill works through the `reactvision-viro` MCP server at `https://mcp.reactvision.xyz/viro`. If no `reactviro_*` tool is available, it is not connected or not signed in: say so, ask the developer to connect it, and do not answer from memory in its place.

- Installed with the ReactVision XR Builder plugin: the server is already added and needs only the sign-in (`/mcp` in Claude Code, the plugin's Connectors tab in Claude and ChatGPT).
- Installed as a skill alone: the developer adds the server. In Claude Code, `claude mcp add --transport http reactvision-viro https://mcp.reactvision.xyz/viro`, then `/mcp` to sign in. In Codex, `codex mcp add reactvision-viro --url https://mcp.reactvision.xyz/viro`, then `codex mcp login reactvision-viro`. In any other client, add that URL as a remote (HTTP) MCP server; https://github.com/ReactVision/viro-mcp#connect lists the steps for each. Signing in needs a free ReactVision Studio account and no API key.

## Ask first

- What the content is fixed to: a surface, a known image, a room or site, a GPS position.
- Whether it must be there in a later session, and whether several devices must see it in the same place at once.
- The target platforms, and whether the place is indoors or outdoors.

Then call `reactviro_get_platform_matrix` before choosing. Cloud anchors, geospatial anchors and VPS run on iOS and Android phones only. Meta Quest and visionOS share a frame through their own anchors (see co-location below).

## Choose the anchor

| The content must | Use | Read first |
| --- | --- | --- |
| Sit on a floor, table or wall, this session only | `ViroARPlane` or `ViroARPlaneSelector`, or an AR hit test from a tap | examples `plane-detection`, `ar-hit-test` |
| Sit on a known picture or poster | `ViroARImageMarker` with a target registered through `ViroARTrackingTargets` | example `image-tracking` |
| Be at the same spot in a later session or on another phone, at room scale | A cloud anchor: host a placed anchor with `hostCloudAnchor()`, or a scanned space with `startScan()` and `finishScan()`, then `resolveCloudAnchor()` by id | doc `VPS_LITE`, example `cloud-anchors` |
| Be at a latitude and longitude outdoors | A geospatial anchor: `createGeospatialAnchor`, `createTerrainAnchor` or `createRooftopAnchor` | example `geospatial`, the GPS accuracy section of `VPS_LITE` |
| Stay aligned across a whole site, with occlusion against the real place | Advanced VPS: `ViroVPS` and `ViroVPSAnchor` against a map kept in ReactVision Studio | doc `VPS_ADVANCED`, examples `v310-vps-scan`, `v310-vps-localize` |
| Be seen in the same place by several devices at once | Co-location: `ViroARCloudAnchor` or `ViroSharedFrame` for the frame, `useViroColocation` and `useViroReplicatedState` for what the devices exchange | doc `CO_LOCATION`, examples `co-location`, `quest-colocation` |

Co-location and Advanced VPS scanning need a paid ReactVision plan and are billed to the team as compute time, as is Advanced VPS server-mode localisation. Tell the developer before building on them, and take the current rules from the two docs.

## Build it

1. Read the doc and the example from the table with `reactviro_get_docs` and `reactviro_get_example` before writing code. The examples are long test screens: copy their call order and result handling, not their UI. For the content you anchor, read `reactviro_get_scene_guide` and build it as the guide describes (lit, with shadows, sharp text, in frame). The templates `placed-content` and `image-marker` (`reactviro_get_example`) are a finished base for content on a surface or an image.
2. Look up each component with `reactviro_get_component_props`, and each method with `reactviro_find_symbol` or `reactviro_search`. The anchor methods are on the `arSceneNavigator` object the scene receives in its props, not on a ref to `ViroARSceneNavigator` held outside the scene.
3. Cloud anchors, geospatial anchors and VPS use the `reactvision` provider, which is the default `provider` on `ViroARSceneNavigator`, with an API key and project from ReactVision Studio set in the `@reactvision/react-viro` Expo plugin. Confirm the option names with `reactviro_search` (`rvApiKey`, `rvProjectId`) before writing them, and never put a key in the chat.
4. Geospatial anchors and GPS-tagged scans need precise location permission as well as the camera. The Expo plugin adds the location permissions when `provider` is `reactvision` or `arcore`, or when only `rvApiKey` is set (not on Quest builds). For a bare React Native app, follow the "Geospatial features only" steps at https://viro-community.readme.io/docs/provider-setup. `VPS_LITE` names the iOS key the precise-location prompt needs, which you add yourself.
5. Run `reactviro_validate_scene` on each scene file, whole and as written, with `platforms` set to the developer's targets, and resolve or report what a platform does not support.
6. Viro Live runs on the web renderer, where cloud, geospatial and VPS anchors do not localise. Use it to check the content itself, placed in a plain node where the anchor's origin will be, and say that the anchoring is untested until it runs on a device.

## What goes wrong

- **A resolve looks frozen.** `resolveCloudAnchor()` matches frames for up to 30 seconds and reports nothing until it ends. Poll `getCloudAnchorStatus()` and show its `message`. There is no `onCloudAnchorStateChange` callback.
- **`finishScan()` fails.** It needs coverage, not a retry: the device has to move through the space between `startScan()` and `finishScan()`. `getScanStatus()` reports each measure against its threshold while scanning.
- **Two transforms that look alike.** `locationTransform` comes from `finishScan()` on the hosting device, `resolvedTransform` from `resolveCloudAnchor()`. They are not interchangeable.
- **Android content drifts after the app returns from the background.** Content positioned from a resolved anchor's `position` does not follow later corrections. On ViroReact 3.2.1 or later (rebuild the Android app after upgrading), put it under `<ViroARPlane anchorId={anchor.anchorId}>`, using the resolve result's `anchor`. Do not copy how the `cloud-anchors` example draws resolved anchors: it positions them from `anchor.position`.
- **Geospatial never becomes ready.** Call `setGeospatialModeEnabled(true)` early. `getEarthTrackingState()` can stay `Localizing` for up to a minute on a cold start, and forever when the user granted only approximate location: check `isLocationAccuracyReduced()` and ask them to enable precise location.
- **Peers appear in the wrong place.** Positions sent between devices are in the shared frame, never world coordinates (`worldToLocation`, `locationToWorld`). Content rendered inside `ViroARCloudAnchor` or `ViroSharedFrame` needs no conversion.
- **Mixed devices.** Co-location is same-family only: phones with phones, Quest with Quest, visionOS with visionOS. Cloud anchors do not exist on Quest or visionOS (`onLocalizeError` reports `ErrorNotSupported`); use `metaSpatialAnchorFrameSource` or `visionOSSharedSpaceFrameSource` there.
- **A VPS location found one day and not the next.** Device-mode localisation does not hold across days or changes of light. Use `localization="server"` for those places. One `ViroVPS` tracks per navigator.
- **`ViroARPlaneSelector` shows no planes.** The scene has to forward `onAnchorFound`, `onAnchorUpdated` and `onAnchorRemoved` to it through a ref. Copy the `plane-detection` example.

For any other failure, pass the error text to `reactviro_diagnose_error`, then check `reactviro_changelog_since` from the developer's ViroReact version: several anchor fixes are recent.

## Report honestly

Anchoring depends on the camera, GPS and the real place, so validation and Viro Live cannot test it. Say which parts you checked with the tools and which the developer has to try on a physical device in the place itself. Never claim an anchor hosted, resolved or localised unless it did on a device.
