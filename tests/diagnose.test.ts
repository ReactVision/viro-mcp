/**
 * Tests for reactviro_diagnose_error's pure logic (src/tools/diagnose.ts):
 * matching real curated traps by symptom text, and the token-extraction
 * heuristic that feeds the doc-search fallback. Same pattern as
 * usage-tool.test.ts / scene.test.ts — test the exported pure functions
 * directly rather than going through McpServer's tool registry.
 */
import { describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { StarterDb } from '../src/db.js';
import { extractSearchTerms, knownTrapLines, loadTraps, matchTraps, registerDiagnoseTools } from '../src/tools/diagnose.js';

describe('loadTraps', () => {
  it('loads the curated known-traps.json', () => {
    const traps = loadTraps();
    expect(traps.length).toBeGreaterThan(0);
    expect(traps.map((t) => t.id)).toContain('nonexistent-per-navigator-scene');
  });
});

describe('matchTraps', () => {
  const traps = loadTraps();

  it('matches the Viro3DScene trap by symptom text', () => {
    const matches = matchTraps(
      'Error: Element type is invalid: expected a string (for built-in components) or a class/function... Component: Viro3DScene',
      traps,
    );
    expect(matches.map((m) => m.trap.id)).toContain('nonexistent-per-navigator-scene');
  });

  it('matches the onClick native crash trap', () => {
    const matches = matchTraps("-[VRTBox setOnClick:]: unrecognized selector sent to instance 0x1234", traps);
    expect(matches.map((m) => m.trap.id)).toContain('onclick-prop-leak');
  });

  it('matches the useState-updater trap', () => {
    const matches = matchTraps(
      'Did you accidentally export a JSX literal instead of a component?\nCheck the render method of `TsxRoot`.',
      traps,
    );
    expect(matches.map((m) => m.trap.id)).toContain('usestate-function-as-updater');
  });

  it('matches the Vite require() trap', () => {
    const matches = matchTraps('Uncaught ReferenceError: require is not defined', traps);
    expect(matches.map((m) => m.trap.id)).toContain('vite-require-in-web-component');
  });

  it('ranks a trap matching more symptom strings above one matching fewer', () => {
    // "Element type is invalid" + "Viro3DScene" both hit the same trap —
    // it should outrank anything matching only one generic phrase.
    const matches = matchTraps('Element type is invalid: ... Viro3DScene', traps);
    expect(matches[0]?.trap.id).toBe('nonexistent-per-navigator-scene');
    expect(matches[0]?.matchedSymptoms.length).toBeGreaterThanOrEqual(2);
  });

  it('returns no matches for unrelated text', () => {
    expect(matchTraps('completely unrelated network timeout', traps)).toEqual([]);
  });

  it('returns the trap whose id is the whole text, ignoring case and spaces', () => {
    expect(matchTraps('  GLTF-Draco-Unsupported \n', traps)).toEqual([
      { trap: traps.find((t) => t.id === 'gltf-draco-unsupported'), matchedSymptoms: ['gltf-draco-unsupported'] },
    ]);
  });

  it('does not count an id inside other text as an id match', () => {
    expect(matchTraps('Is this gltf-draco-unsupported?', traps)).toEqual([]);
  });

  it('has a unique id for every trap', () => {
    const ids = traps.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([
    [
      'ar-plane-selector-needs-anchor-event-wiring',
      'ViroARPlaneSelector shows no planes. Tracking is TRACKING_NORMAL and ARKit is finding planes, but nothing is drawn.',
    ],
    [
      'android-tracking-flicker-camera-config',
      'Galaxy A56: onTrackingUpdated flips between TRACKING_NORMAL and TRACKING_UNAVAILABLE (TRACKING_REASON_NONE) about ten times a second, and ARCore logs "VIO is not tracking". Planes keep vanishing.',
    ],
    [
      'ar-content-jumps-until-tracking-normal',
      'Text and menu labels placed at the root of ViroARScene keep blinking and moving while tracking starts, drifting or jumping until it settles.',
    ],
    [
      'cloud-anchor-host-descriptor-upload-timeout-android',
      'hostCloudAnchor failed (provider reactvision, Android): Descriptor upload failed: timeout',
    ],
    [
      'cloud-anchor-content-displaced-after-resume-android',
      'After the app comes back from the background, cloud anchors are displaced from their physical locations. Content placed with resolveCloudAnchor drifts after resume.',
    ],
    [
      'android-geospatial-pose-poll-hidden-screen',
      'Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0\n#01 pc 00000000004a1b2c libviro_renderer.so (Java_com_viro_core_ARScene_nativeGetCameraGeospatialPose+44)',
    ],
    [
      'android-rn-screens-pulltransaction-race',
      'Fatal signal 11 (SIGSEGV) in tid 8123 (mqt_v_js)\n#00 pc 0000000000123abc libreactnative.so (facebook::react::MountingCoordinator::pullTransaction(bool) const+520)\n#01 pc 0000000000456def libreactnative.so (facebook::react::FabricUIManagerBinding::schedulerDidFinishTransaction+88)',
    ],
    [
      'android-camera-before-renderer-javavm-null',
      "Abort message: 'VROPlatformUtil.cpp:589: getJNIEnv: ASSERTION FAILED\n  Expression: sVM != nullptr'",
    ],
    [
      'ios-camera-upside-down-uiscene',
      'Since moving the iOS app to a SceneDelegate the AR camera feed is upside down, rotated 180 degrees with the content.',
    ],
    ['ar-plane-selector-needs-anchor-event-wiring', 'I tap the floor but no planes appear and nothing is placed.'],
    ['physics-velocity-prop-is-constant', 'The thrown ball ignores gravity and goes straight through the pins.'],
    ['physics-kinematic-body-acts-as-wall', 'The ball bounces off the pins and the pins do not fall.'],
    ['physics-thin-or-scaled-static-collider', 'The ball slides sideways on the lane and falls through the lane.'],
  ])('matches only %s for its error text', (id, errorText) => {
    expect(matchTraps(errorText, traps).map((m) => m.trap.id)).toEqual([id]);
  });
});

describe('knownTrapLines', () => {
  it('lists the plane selector trap for ViroARPlaneSelector', () => {
    const text = knownTrapLines('ViroARPlaneSelector').join('\n');
    expect(text).toContain('## Known traps');
    expect(text).toContain('`ar-plane-selector-needs-anchor-event-wiring`');
    expect(text).toContain('handleAnchorFound');
  });

  it('gives no lines for a component with no trap', () => {
    expect(knownTrapLines('ViroAmbientLight')).toEqual([]);
  });

  it('names components by their full Viro name', () => {
    const named = loadTraps().flatMap((t) => t.components ?? []);
    for (const c of named) expect(c).toMatch(/^Viro[A-Z0-9]\w*$/);
  });
});

describe('reactviro_diagnose_error with no match', () => {
  const hit = { path: 'CHANGELOG.md', pkg: 'infra', language: 'markdown', line: 3, text: 'network timeout' };

  async function diagnose(errorText: string, searchHits: unknown[]) {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerDiagnoseTools(server, { search: () => searchHits } as unknown as StarterDb);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
    const result = await client.callTool({ name: 'reactviro_diagnose_error', arguments: { error_text: errorText } });
    await client.close();
    return result as { content: { text: string }[]; structuredContent: Record<string, unknown> };
  }

  it.each([['no search hits', []], ['search hits', [hit]]])('lists every known trap with %s', async (_, hits) => {
    const result = await diagnose('completely unrelated network timeout', hits);
    const traps = loadTraps();
    expect(result.structuredContent.matched).toBe(false);
    expect(result.structuredContent.known_traps).toEqual(traps.map((t) => ({ id: t.id, title: t.title })));
    for (const t of traps) expect(result.content[0]!.text).toContain(`- \`${t.id}\`: ${t.title}`);
  });

  it('answers a trap id with that trap', async () => {
    const result = await diagnose('gltf-draco-unsupported', []);
    expect(result.structuredContent).toEqual({
      matched: true,
      traps: [{ id: 'gltf-draco-unsupported', title: expect.any(String), matched_symptoms: ['gltf-draco-unsupported'] }],
    });
  });
});

describe('extractSearchTerms', () => {
  it('drops common stopwords and short tokens', () => {
    const terms = extractSearchTerms('TypeError: undefined is not a function at MyComponent (foo.js:12)', 8);
    expect(terms).not.toMatch(/\bTypeError\b/);
    expect(terms).not.toMatch(/\bundefined\b/);
    expect(terms).toContain('MyComponent');
  });

  it('dedupes and caps at the given limit', () => {
    const terms = extractSearchTerms('AAAA AAAA BBBB CCCC DDDD EEEE FFFF GGGG HHHH', 3);
    expect(terms.split(' ')).toEqual(['AAAA', 'BBBB', 'CCCC']);
  });

  it('returns an empty string for text with no usable tokens', () => {
    expect(extractSearchTerms('!!! ??? ...', 8)).toBe('');
  });
});
