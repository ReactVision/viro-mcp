---
name: project-setup
description: Set up ViroReact in a new or existing Expo or React Native app for iOS, Android, Meta Quest, visionOS or the web, and get a first AR or VR scene running.
---

# Setting up ViroReact

Use this when a developer wants to start with ViroReact, add it to an existing app, or target a new platform.

## If the ReactVision tools are missing

This skill works through the `reactvision-viro` MCP server at `https://mcp.reactvision.xyz/viro`. If no `reactviro_*` tool is available, it is not connected or not signed in: say so, ask the developer to connect it, and do not answer from memory in its place.

- Installed with the ReactVision XR Builder plugin: the server is already added and needs only the sign-in (`/mcp` in Claude Code, the plugin's Connectors tab in Claude and ChatGPT).
- Installed as a skill alone: the developer adds the server. In Claude Code, `claude mcp add --transport http reactvision-viro https://mcp.reactvision.xyz/viro`, then `/mcp` to sign in. In Codex, `codex mcp add reactvision-viro --url https://mcp.reactvision.xyz/viro`, then `codex mcp login reactvision-viro`. In any other client, add that URL as a remote (HTTP) MCP server; https://github.com/ReactVision/viro-mcp#connect lists the steps for each. Signing in needs a free ReactVision Studio account and no API key.

## Ask first

- New app or existing one? Expo or React Native CLI?
- Which platforms: iOS, Android, Meta Quest, visionOS, the web?
- AR, VR, or both?

## Find the current requirements

Versions move, so read them rather than assuming:

1. `reactviro_get_docs` with `README` for the supported platforms. For the React Native and Expo versions the current release needs, read the top of https://viro-community.readme.io/docs/installation-instructions.
2. `reactviro_get_platform_matrix` for what iOS, Android, Meta Quest and visionOS support (it does not cover the web; use the web docs in step 3).
3. Per platform: `QUEST_SETUP` for Meta Quest, `VISIONOS_SETUP` for visionOS, `INTEGRATION` and `USAGE` for the web renderer.
4. Installation, with permissions and build configuration: https://viro-community.readme.io/docs/integrating-with-expo (Expo) or https://viro-community.readme.io/docs/integrating-viroreact-with-react-native-no-expo (React Native CLI).

## New Expo app

The quickest start is ReactVision's starter kit: https://github.com/ReactVision/expo-starter-kit-typescript. Clone it, follow its README, then check the installed `@reactvision/react-viro` version and upgrade to 3.5.0 or later if it is older (the lockfile may pin an earlier one).

## Adding ViroReact to an app

1. Install `@reactvision/react-viro`.
2. Expo: add `@reactvision/react-viro` to `plugins` in the app config. Its options include `ios.cameraUsagePermission` (replaces the default camera prompt text), `android.xRMode` (`AR`, `GVR`, `OVR_MOBILE`, `QUEST`) and, for Quest, `android.questAppId`. https://viro-community.readme.io/docs/integrating-with-expo and `QUEST_SETUP` list more; do not guess option names.
3. React Native CLI: follow the iOS and Android steps at https://viro-community.readme.io/docs/integrating-viroreact-with-react-native-no-expo.
4. ViroReact is a native module, so it does not run in Expo Go. Build a development build (`expo prebuild` then `expo run:ios` or `expo run:android`, or EAS), and run it on a physical device: AR needs a real camera.
5. Optional packages, only when needed: `@reactvision/react-viro-face-tracking` for front-camera face AR (it adds the iOS TrueDepth API, which App Store review checks), `@reactvision/react-viro-onnx` for on-device object detection, `@reactvision/viro-web-renderer` for the web.

## First scene

1. Read `reactviro_get_scene_guide`, then write the scene TSX from the props `reactviro_get_component_props` returns, shaped to what the developer wants and finished as the guide describes (lit, with shadows, in frame). Where a template matches (`reactviro_list_examples` with `tags: ["template"]`), start from it and copy it whole; from the feature demos take only how an API is called, not their look. Text, buttons and panels come from viro's UI kit, imported from `@reactvision/react-viro`, which needs version 3.5.0 or later.
2. Run `reactviro_validate_scene` on each scene file, whole and as written, with `platforms` set to the developer's targets among `ios`, `android`, `quest` and `visionos` (there is no `web` value: check web support in the `INTEGRATION` and `USAGE` docs), and resolve or report what a platform does not support.
3. Show it with Viro Live (`reactviro_live_preview`) so the developer sees it before building.
4. Wire it into the app with `ViroARSceneNavigator` (phone AR) or, when Meta Quest or visionOS is a target, `ViroXRSceneNavigator` (`arInitialScene` and `vrInitialScene`, or `initialScene` for both). Use `ViroVRSceneNavigator` for Cardboard VR on phones, never as a Quest panel screen. List any assets the scene needs (`reactviro_validate_scene` returns them).

## Report honestly

Say which steps you took from the docs and which the developer still has to run. Never claim the app was built or tested on a device unless it was.
