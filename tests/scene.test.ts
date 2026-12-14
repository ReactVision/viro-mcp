import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { lintScene, registerSceneTools, stripComponentPrefix, unknownComponentsIn, type LintContext } from '../src/tools/scene.js';
import type { StarterDb } from '../src/db.js';
import { fileURLToPath } from 'url';

// vendor/examples is not committed: `npm run vendor:examples` writes it from a viro checkout.
const vendored = existsSync(fileURLToPath(new URL('../vendor/examples/kit/index.ts', import.meta.url)));

/** One captured `registerTool` call; the stub server below records these. */
interface RegisteredTool {
  cfg: { inputSchema: z.ZodTypeAny };
  handler: (args: Record<string, unknown>) => Promise<{
    content: { type: string; text: string }[];
    structuredContent?: {
      errors?: number;
      index_note?: string;
      issues?: { kind: string; line: number; column?: number; message: string }[];
      assets?: {
        local: { path: string; line: number; kind: string }[];
        remote: { uri: string; line: number }[];
      };
      platform_support?: {
        features_used: string[];
        reports: { platform: string; unsupported: { feature: string; reasons: { reason: string; line: number }[]; notes: string }[] }[];
      };
    };
  }>;
}

// Regression test for a real bug in reactviro_validate_scene's "did you mean"
// suggestion: it compared the first 4 characters of the unknown tag against
// every known name, e.g. "ViroBox".slice(0,4) = "viro" — which every single
// component name contains, since they all share the Viro/Studio prefix. The
// "suggestion" was effectively whatever came first in Map iteration order,
// for ANY unknown tag, not an actual closest match.
describe('stripComponentPrefix', () => {
  it('strips the shared Viro/Studio prefix', () => {
    expect(stripComponentPrefix('ViroBox')).toBe('Box');
    expect(stripComponentPrefix('StudioARScene')).toBe('ARScene');
  });

  it('leaves names without the prefix untouched', () => {
    expect(stripComponentPrefix('SomethingElse')).toBe('SomethingElse');
  });
});

// The failure this exists for: a paying team's agent wrote <ViroCylinder>,
// which has never existed on any platform, and the only signal it got back was
// the harness's "no web implementation yet" — so it concluded the component
// was real but unported, and spent a render pass replacing every cylinder with
// a box. Only this server holds the component index, so only it can tell the
// two apart.
describe('unknownComponentsIn', () => {
  const db = {
    listApi: () =>
      ['ViroBox', 'ViroSphere', 'ViroGeometry', 'ViroARScene'].map((name) => ({
        path: `components/${name}.tsx`,
        props_json: null,
        events_json: null,
      })),
    // A file the indexer found no props in is listed here but not by listApi.
    listFiles: () => ({ total: 1, rows: [{ path: 'ViroWorkspace/viro/components/ViroNode.tsx' }] }),
  } as unknown as Parameters<typeof unknownComponentsIn>[1];

  it('flags a component that does not exist, with the closest real name', () => {
    const found = unknownComponentsIn(
      `import { ViroCylinder } from '@reactvision/react-viro';
       export default () => <ViroCylinder radius={1} />;`,
      db,
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.tag).toBe('ViroCylinder');
    expect(found[0]!.line).toBe(2);
  });

  it('says nothing about components that are real', () => {
    expect(
      unknownComponentsIn(
        `export default () => <ViroARScene><ViroBox /><ViroSphere /></ViroARScene>;`,
        db,
      ),
    ).toEqual([]);
  });

  it('knows a component the index has no props for', () => {
    expect(unknownComponentsIn(`export default () => <ViroNode><ViroBox /></ViroNode>;`, db)).toEqual([]);
  });

  it('validate_scene reports only the invented component, not one the index has no props for', async () => {
    let validate: RegisteredTool['handler'] | undefined;
    const server = {
      registerTool: (name: string, _cfg: unknown, handler: RegisteredTool['handler']) => {
        if (name === 'reactviro_validate_scene') validate = handler;
      },
    } as unknown as McpServer;
    registerSceneTools(server, db);
    const r = await validate!({ tsx: `export default () => <ViroNode><ViroCylinder /></ViroNode>;` });
    const text = r.content.map((c) => c.text).join('\n');
    expect(text).toContain('Unknown component "ViroCylinder"');
    expect(text).not.toContain('Unknown component "ViroNode"');
  });

  it("leaves the caller's own Viro-prefixed wrapper alone", () => {
    expect(
      unknownComponentsIn(
        `const ViroCard = () => <ViroBox />;
         export default () => <ViroCard />;`,
        db,
      ),
    ).toEqual([]);
  });

  it('ignores tags that are not Viro or Studio components', () => {
    expect(
      unknownComponentsIn(`export default () => <View><Text /></View>;`, db),
    ).toEqual([]);
  });

  it('reports a repeated bad tag once', () => {
    const found = unknownComponentsIn(
      `export default () => <><ViroCylinder /><ViroCylinder /></>;`,
      db,
    );
    expect(found).toHaveLength(1);
  });
});

// The two scene tools whose observed -32602s were a caller guessing an
// argument name. `platform` is a plain rename and is repaired at the
// transport seam (tests/argAliases.test.ts covers that half); these assert
// the half that has to live in the schema, because `path` and `components`
// are not renames of anything this server accepts.
describe('scene tool argument schemas', () => {
  function sceneTools(): Map<string, RegisteredTool> {
    const tools = new Map<string, RegisteredTool>();
    const server = {
      registerTool: (name: string, cfg: RegisteredTool['cfg'], handler: RegisteredTool['handler']) => {
        tools.set(name, { cfg, handler });
      },
    } as unknown as McpServer;
    // validate_scene's handler reads the component index; an empty one is enough
    // for the platform report, which reads only the static matrix files.
    registerSceneTools(server, {
      listApi: () => [],
      listFiles: () => ({ total: 0, rows: [] }),
    } as unknown as StarterDb);
    return tools;
  }

  const tool = (name: string) => {
    const found = sceneTools().get(name);
    if (!found) throw new Error(`${name} was not registered`);
    return found;
  };

  const rejection = (schema: z.ZodTypeAny, args: unknown): string => {
    const result = schema.safeParse(args);
    if (result.success) throw new Error('expected the schema to reject these arguments');
    return result.error.issues.map((i) => i.message).join('\n');
  };

  describe('validate_scene platforms', () => {
    const schema = () => tool('reactviro_validate_scene').cfg.inputSchema;

    it('accepts a bare platform string, which is what the `platform` rename produces', () => {
      expect(schema().safeParse({ tsx: '<ViroBox />', platforms: 'quest' }).success).toBe(true);
    });

    it('still accepts an array of platforms', () => {
      expect(schema().safeParse({ tsx: '<ViroBox />', platforms: ['ios', 'quest'] }).success).toBe(true);
    });

    it('still rejects a platform that is not in the matrix', () => {
      expect(schema().safeParse({ tsx: '<ViroBox />', platforms: 'windows' }).success).toBe(false);
    });

    it('points a caller passing `components` at get_platform_matrix', () => {
      const message = rejection(schema(), { components: ['ViroBox'], platforms: ['quest'] });
      expect(message).toContain('reactviro_get_platform_matrix');
    });

    const run = async (args: Record<string, unknown>) => {
      const { cfg, handler } = tool('reactviro_validate_scene');
      return handler(cfg.inputSchema.parse(args) as Record<string, unknown>);
    };

    it('reports on only the named platform when given a bare string', async () => {
      const result = await run({ tsx: 'export default () => <ViroPortalScene />;', platforms: 'quest' });
      expect(result.structuredContent?.platform_support?.reports.map((r) => r.platform)).toEqual(['quest']);
    });

    it('defaults to every platform when none is given', async () => {
      const result = await run({ tsx: 'export default () => <ViroPortalScene />;' });
      expect(result.structuredContent?.platform_support?.reports.map((r) => r.platform)).toEqual([
        'ios', 'android', 'quest', 'visionos',
      ]);
    });

    it('reports on no platform for an explicit empty array', async () => {
      const result = await run({ tsx: 'export default () => <ViroPortalScene />;', platforms: [] });
      expect(result.structuredContent?.platform_support?.reports).toEqual([]);
    });

    it('lists an unsupported feature with the tag and line that use it', async () => {
      const result = await run({
        tsx: 'export default () => <ViroPortalScene />;',
        platforms: ['ios', 'visionos'],
      });
      const support = result.structuredContent?.platform_support;
      expect(support?.features_used).toEqual(['Portals (ViroPortalScene)']);
      expect(support?.reports[0]).toEqual({ platform: 'ios', unsupported: [] });
      expect(support?.reports[1]?.unsupported).toMatchObject([
        { feature: 'Portals (ViroPortalScene)', reasons: [{ reason: '<ViroPortalScene>', line: 1 }] },
      ]);
      const text = result.content.map((c) => c.text).join('\n');
      expect(text).toContain('## Platform support');
      expect(text).toContain('❌ **Portals (ViroPortalScene)**');
    });

    it('gives an unsupported platform only the notes that name it', async () => {
      const result = await run({
        tsx: 'export default () => <><ViroARPlaneSelector /><ViroVideo source={{ uri: "a.mp4" }} stereoMode="none" /><Viro360Video source={{ uri: "a.mp4" }} /></>;',
        platforms: ['visionos'],
      });
      const notes = Object.fromEntries((result.structuredContent?.platform_support?.reports[0]?.unsupported ?? []).map((u) => [u.feature, u.notes]));
      expect(notes['Plane Detection (horizontal)']).toBe('');
      expect(notes['360° Video']).toContain('visionOS');
    });

    it('says so when the scene touches no platform-significant feature', async () => {
      const result = await run({ tsx: 'export default () => <View />;' });
      expect(result.structuredContent?.platform_support?.features_used).toEqual([]);
      expect(result.content[0]!.text).toContain('No platform-significant features detected');
    });

    it('lists the local files and remote URIs the scene needs', async () => {
      const result = await run({
        tsx: [
          'export default () => <>',
          "  <Viro3DObject source={require('./res/robot.glb')} type=\"GLB\" />",
          "  <ViroImage source={{ uri: 'https://example.com/poster.png' }} />",
          '</>;',
        ].join('\n'),
        platforms: [],
      });
      expect(result.structuredContent?.assets).toEqual({
        local: [{ path: './res/robot.glb', line: 2, kind: '3D model' }],
        remote: [{ uri: 'https://example.com/poster.png', line: 3 }],
      });
      const text = result.content[0]!.text;
      expect(text).toContain('## Local files to provide');
      expect(text).toContain('`./res/robot.glb`');
      expect(text).toContain('## Remote URIs');
      expect(text.indexOf('## Platform support')).toBeLessThan(text.indexOf('## Local files to provide'));
    });
  });

  describe('validate_scene', () => {
    const schema = () => tool('reactviro_validate_scene').cfg.inputSchema;

    it('tells a caller passing `path` that the server cannot read files', () => {
      const message = rejection(schema(), { path: '/Users/me/Scene.tsx' });
      expect(message).toContain('cannot read your filesystem');
    });

    it('says the same when tsx is simply missing', () => {
      expect(rejection(schema(), {})).toContain('cannot read your filesystem');
    });

    it('still accepts a plain tsx string', () => {
      expect(schema().safeParse({ tsx: '<ViroBox />' }).success).toBe(true);
    });
  });

  // createSourceFile never throws, so broken TSX used to come back with 0 errors.
  describe('validate_scene parse errors', () => {
    const run = async (tsx: string) => {
      const { cfg, handler } = tool('reactviro_validate_scene');
      return handler(cfg.inputSchema.parse({ tsx, platforms: [] }) as Record<string, unknown>);
    };
    const parseErrors = async (tsx: string) =>
      (await run(tsx)).structuredContent?.issues?.filter((i) => i.kind === 'parse_error') ?? [];

    it('reports an unclosed tag at its line', async () => {
      const found = await parseErrors(
        'export default () => (\n  <ViroARScene>\n    <ViroBox position={[0, 0, -1]} />\n);',
      );
      expect(found[0]).toMatchObject({ line: 2, column: 4 });
      expect(found[0]!.message).toContain("'ViroARScene' has no corresponding closing tag");
    });

    it('reports a mismatched closing tag, first in the text report', async () => {
      const r = await run('export default () => (\n  <ViroARScene>\n    <ViroNode>\n    </ViroBox>\n  </ViroARScene>\n);');
      expect(r.structuredContent?.issues?.[0]).toMatchObject({ kind: 'parse_error', line: 4, column: 7 });
      expect(r.content[0]!.text).toContain("**L4:7** [parse_error] Expected corresponding JSX closing tag for 'ViroNode'.");
    });

    it('reports a stray brace and counts it as an error', async () => {
      const r = await run('export default () => {\n  return null;\n}}\n');
      expect(r.structuredContent?.issues).toMatchObject([{ kind: 'parse_error', line: 3 }]);
      expect(r.structuredContent?.errors).toBe(1);
      expect(r.content[0]!.text).toContain('1 error');
    });

    it('lists at most ten and says how many it left out', async () => {
      const r = await run(Array(15).fill('}').join('\n'));
      expect(r.structuredContent?.issues).toHaveLength(10);
      expect(r.structuredContent?.errors).toBe(10);
      expect(r.content[0]!.text).toContain('5 more parse errors not listed');
    });

    it('reports none for unresolved imports and undeclared names', async () => {
      expect(await parseErrors(
        "import { Thing } from './missing';\nexport default () => <ViroARScene><ViroBox onClick={undeclared} /><Thing /></ViroARScene>;",
      )).toEqual([]);
    });

    it.skipIf(!vendored)('reports none for the vendored templates and samples', async () => {
      const root = new URL('../vendor/examples/', import.meta.url);
      const files = readdirSync(root).filter((f) => f.endsWith('.tsx')).map((f) => new URL(f, root));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) expect(await parseErrors(readFileSync(file, 'utf8')), file.pathname).toEqual([]);
    });
  });
});

// The checks behind an unplayable AR bowling scene: values of the wrong shape,
// props from another renderer, and scenes that validate but do not behave.
describe('validate_scene value and structure checks', () => {
  type Issue = { level: string; kind: string; component?: string; prop?: string; line: number; message: string; suggestion?: string };
  const prop = (name: string, type: string) => ({ name, type, optional: true });
  const row = (name: string, props: { name: string; type: string; optional: boolean }[], events: string[] = []) => ({
    path: `ViroWorkspace/viro/components/${name}.tsx`,
    props_json: JSON.stringify(props),
    events_json: JSON.stringify(events.map((e) => ({ name: e, signature: '() => void' }))),
  });
  const node = [prop('position', 'Viro3DPoint'), prop('rotation', 'ViroRotation'), prop('scale', 'ViroScale'), prop('physicsBody', 'ViroPhysicsBody'), prop('opacity', 'number')];
  const rows = [
    row('ViroBox', [...node, prop('width', 'number'), prop('height', 'number'), prop('length', 'number')], ['onClick']),
    row('ViroSphere', [...node, prop('radius', 'number')], ['onClick']),
    row('Viro3DObject', [...node, prop('source', 'any')]),
    row('ViroText', [...node, prop('text', 'string'), prop('style', 'ViroTextStyle')]),
    row('ViroNode', node),
    row('ViroARPlaneSelector', [prop('alignment', '"Horizontal" | "HorizontalUpward" | "Vertical"')], ['onPlaneSelected']),
    row('ViroARScene', node, ['onAnchorFound', 'onAnchorUpdated', 'onAnchorRemoved']),
    row('ViroScene', node),
    row('ViroQuad', [...node, prop('uvCoordinates', 'ViroUVCoordinate[]')]),
    row('ViroPolygon', [...node, prop('uvCoordinates', 'ViroUVCoordinate')]),
    row('ViroParticleEmitter', [...node, prop('spawnBehavior', 'any')]),
    row('ViroPortal', node),
    row('ViroARSceneNavigator', [prop('initialScene', 'any'), prop('style', 'ViewProps["style"]')]),
    row('ViroARSceneNavigator.web', [prop('initialScene', 'any'), prop('webRendererOptions', 'any')]),
    row('ViroController', [prop('position', 'Viro3DPoint')]),
  ];
  const meta: Record<string, unknown> = {
    open_schemas: ['ViroController'],
    type_aliases: {
      Viro3DPoint: { kind: 'tuple3' },
      ViroRotation: { kind: 'tuple3' },
      ViroScale: { kind: 'tuple3' },
      ViroPhysicsBodyType: { kind: 'enum', values: ['Dynamic', 'Kinematic', 'Static'] },
      ViroPhysicsBodyShapeType: { kind: 'enum', values: ['Box', 'Sphere', 'Compound'] },
      ViroPhysicsBody: { kind: 'object', members: { type: 'ViroPhysicsBodyType', shape: 'ViroPhysicsBodyShape', mass: 'number', velocity: 'number[]' } },
      ViroPhysicsBodyShape: { kind: 'object', members: { type: 'ViroPhysicsBodyShapeType', params: 'number[]' } },
      ViroMaterial: { kind: 'object', members: Object.fromEntries(['lightingModel', 'diffuseColor', 'diffuseTexture', 'roughness', 'metalness', 'shaderModifiers', 'cullMode', 'blendMode', 'alpha'].map((k) => [k, 'any'])) },
      ViroRegisterableAnimation: { kind: 'object', members: { duration: 'number', delay: 'number', easing: 'string', properties: '{ positionX?: number | string; scaleX?: number | string; opacity?: number | string; }' } },
    },
    exports: ['ViroARScene', 'ViroBox', 'ViroMaterials', 'ViroAnimations', 'ViroText', 'useGameLoop'],
  };
  const metaTable = {
    prepare: () => ({ get: (key: string) => (key in meta ? { value: JSON.stringify(meta[key]) } : undefined) }),
  };

  const validator = (db: unknown) => {
    let tool: { cfg: { outputSchema: z.ZodTypeAny }; handler: RegisteredTool['handler'] } | undefined;
    const server = {
      registerTool: (name: string, cfg: { outputSchema: z.ZodTypeAny }, handler: RegisteredTool['handler']) => {
        if (name === 'reactviro_validate_scene') tool = { cfg, handler };
      },
    } as unknown as McpServer;
    registerSceneTools(server, { listApi: () => rows, listFiles: () => ({ total: 0, rows: [] }), ...(db as object) } as unknown as StarterDb);
    const run = async (tsx: string) => {
      const r = await tool!.handler({ tsx, platforms: [] });
      expect(tool!.cfg.outputSchema.safeParse(r.structuredContent).success).toBe(true);
      return r;
    };
    return Object.assign(async (tsx: string) => ((await run(tsx)).structuredContent?.issues ?? []) as Issue[], { run });
  };
  const validate = validator({ db: metaTable });
  const kinds = (issues: Issue[]) => issues.map((i) => `${i.level} ${i.kind}${i.prop ? ` ${i.prop}` : ''}`);

  it('reports literal values of the wrong shape, nested object members included', async () => {
    const issues = await validate(`
      const PINS = [[[0, 0, -1], [1, 0, -1]]] as [number, number, number][];
      export default () => <ViroARScene>
        <ViroBox position={PINS[0]} scale="0.5" opacity="1" physicsBody={{ type: 'Rigid' }} />
        <ViroSphere position={[0, 1]} rotation={[0, '45', 0]} physicsBody={{ type: 'Dynamic', shape: { type: 'Ball', params: [0.1] } }} />
        <ViroARPlaneSelector alignment="Floor" />
      </ViroARScene>;`);
    expect(issues.filter((i) => i.kind === 'invalid_value').map((i) => `${i.prop}: ${i.message}`)).toEqual([
      'position: <ViroBox> position is every element of PINS is wrong: a nested array; expected [x, y, z] numbers',
      'scale: <ViroBox> scale is a string; expected [x, y, z] numbers',
      'opacity: <ViroBox> opacity is a string ("1"); expected a number',
      'physicsBody: <ViroBox> physicsBody is type: "Rigid", which is not one of "Dynamic", "Kinematic", "Static"',
      'position: <ViroSphere> position is 2 elements; expected 3 ([x, y, z])',
      'rotation: <ViroSphere> rotation is an array containing a string; expected [x, y, z] numbers',
      'physicsBody: <ViroSphere> physicsBody is shape: type: "Ball", which is not one of "Box", "Sphere", "Compound"',
      'alignment: <ViroARPlaneSelector> alignment is "Floor", which is not one of "Horizontal", "HorizontalUpward", "Vertical"',
    ]);
    expect(issues.every((i) => i.kind !== 'invalid_value' || i.level === 'error')).toBe(true);
  });

  it('checks both branches of a conditional and a const declared once', async () => {
    const issues = await validate(`
      const LANE = [0, 0];
      export default ({ on }) => <ViroNode position={on ? [0, 0, 0] : [1, 2]}><ViroBox position={LANE} /></ViroNode>;`);
    expect(kinds(issues)).toEqual(['error invalid_value position', 'error invalid_value position']);
  });

  it('says nothing about values it cannot know or that fit', async () => {
    expect(await validate(`
      const PINS = [[0, 0, -1], [[1, 0, -1]]];
      const at = (i) => [i, 0, 0];
      export default ({ p, i }) => {
        const shadowed = [0, 0];
        const f = (shadowed) => <ViroBox position={shadowed} />;
        return <ViroARScene>
          <ViroBox position={PINS[i]} scale={[0.2, 0.2, 0.2]} rotation={at(i)} opacity={p.o} />
          <ViroBox position={[...p]} physicsBody={{ type: 'Dynamic', mass: 2, velocity: [0, 0, 0], unknownKey: 'x' }} />
          <ViroText text="t" scale={[0.3, 0.3, 0.3]} position={p.at} />
        </ViroARScene>;
      };`)).toEqual([]);
  });

  it('does not resolve a name a destructured binding shadows', async () => {
    expect(await validate(`
      const scale = 0.5;
      function Pin({ scale }) { return <ViroBox scale={scale} />; }
      export default () => { const { position } = props; const position2 = 1; return <ViroBox position={position} />; };`)).toEqual([]);
    expect(await validate(`
      import { position } from './layout';
      function label() { const position = 'top'; return position; }
      export default () => <ViroBox position={position} />;`)).toEqual([]);
  });

  it('warns about a prop only the web renderer reads, and only warns for an open schema', async () => {
    const issues = await validate(`export default () => <>
      <ViroARSceneNavigator initialScene={{}} webRendererOptions={{}} style={{ flex: 1 }} bogus={1} />
      <ViroController position={[0, 0, 0]} onClick={() => {}} />
    </>;`);
    expect(kinds(issues)).toEqual([
      'warning web_only_prop webRendererOptions',
      'error unknown_prop bogus',
      'warning unknown_prop onClick',
    ]);
  });

  it('warns about a plane selector with no ref, or one that never receives anchors, with the known trap', async () => {
    const issues = await validate(`export default () => <ViroARScene>
      <ViroARPlaneSelector><ViroBox /></ViroARPlaneSelector>
    </ViroARScene>;`);
    expect(kinds(issues)).toEqual(['warning unwired_plane_selector']);
    expect(issues[0]).toMatchObject({ line: 2 });
    expect(issues[0]!.message).toContain('has no ref');
    expect(issues[0]!.suggestion).toContain('handleAnchorFound');

    const noForwarding = await validate(`export default () => { const r = useRef(null);
      return <ViroARScene><ViroARPlaneSelector ref={r} /></ViroARScene>; };`);
    expect(noForwarding[0]!.message).toContain('no handleAnchorFound call');

    expect(await validate(`export default () => <ViroARScene onAnchorFound={(a) => r.current?.handleAnchorFound(a)}>
      <ViroARPlaneSelector ref={r} /></ViroARScene>;`)).toEqual([]);
    // The ref comes from props or a spread, so the forwarding can be in another file.
    expect(await validate(`export default (props) => <ViroARPlaneSelector ref={props.selectorRef} />;`)).toEqual([]);
    expect(await validate(`export default ({ selectorRef }) => <ViroARPlaneSelector ref={selectorRef} />;`)).toEqual([]);
    expect(kinds(await validate(`export const Selector = (p) => <ViroARPlaneSelector {...p} />;`))).toEqual(['warning spread_skipped']);
  });

  it('checks no spread of the kit\'s ring on a ViroPolygon, and still warns on other spreads', async () => {
    expect(await validate(`export default () => <ViroPolygon {...ViroUI.ring(0.12, 0.1)} />;`)).toEqual([]);
    expect(kinds(await validate(`export default (p) => <ViroPolygon {...ViroUI.ring(0.12, 0.1)} {...p} />;`))).toEqual(['warning spread_skipped']);
  });

  it('warns about text too small to read from 2 m, only from literal sizes', async () => {
    const issues = await validate(`
      const S = { fontSize: 72 };
      export default ({ styles, s }) => <ViroARScene>
        <ViroText text="a" scale={[0.008, 0.008, 0.008]} style={{ fontSize: 48 }} />
        <ViroText text="b" scale={[0.05, 0.05, 0.05]} />
        <ViroText text="c" scale={[0.012, 0.012, 0.012]} style={S} />
        <ViroText text="ok" scale={[0.3, 0.3, 0.3]} style={{ fontSize: 30 }} />
        <ViroText text="caption at 2 m" scale={[0.06, 0.06, 0.06]} style={{ fontSize: 48 }} />
        <ViroText text="readable" scale={[0.1, 0.1, 0.1]} style={{ fontSize: 48 }} />
        <ViroText text="unknown size" scale={[0.008, 0.008, 0.008]} style={styles.label} />
        <ViroText text="unknown scale" scale={s} style={{ fontSize: 48 }} />
      </ViroARScene>;`);
    expect(issues.map((i) => `${i.kind} L${i.line}`)).toEqual(['text_too_small L4', 'text_too_small L5', 'text_too_small L6', 'text_too_small L8']);
    expect(issues[0]!.message).toContain('capitals about 0.269 cm tall, readable on a phone (10 px) only within 0.167 m');
    expect(issues[3]!.suggestion).toContain('fontSize 48 needs scale 0.0959 or more at 2 m');
  });

  it('counts the scale of the nodes around a text', async () => {
    const issues = await validate(`
      export default ({ items, s }) => <ViroARScene>
        <ViroNode scale={[0.5, 0.5, 0.5]}>
          <ViroText text="halved" scale={[0.1, 0.1, 0.1]} style={{ fontSize: 48 }} />
        </ViroNode>
        <ViroNode scale={[0.05, 0.05, 0.05]}>
          <ViroText text="no own scale" style={{ fontSize: 48 }} />
        </ViroNode>
        <ViroNode scale={[0.1, 0.1, 0.1]}>
          <ViroText text="panel at 0.1" style={{ fontSize: 48 }} />
        </ViroNode>
        <ViroNode scale={[0.5, 0.5, 0.5]}>
          {items.map((i) => <ViroText key={i} text={i} scale={[0.1, 0.1, 0.1]} style={{ fontSize: 48 }} />)}
        </ViroNode>
        <ViroNode scale={s}>
          <ViroText text="unknown parent" style={{ fontSize: 48 }} />
        </ViroNode>
      </ViroARScene>;`);
    expect(issues.map((i) => `${i.kind} L${i.line}`)).toEqual(['text_too_small L4', 'text_too_small L7', 'text_too_small L13']);
    expect(issues[0]!.message).toContain("scale 0.05 (its own times its parent nodes')");
  });

  it('follows the scale a wrapper component or a spread helper sets, at each place it is used', async () => {
    const issues = await validate(`
      const textBox = (s: number) => ({ scale: [s, s, s] as [number, number, number], width: 6, height: 1 });
      function Label({ text, scale = 0.1, position }) {
        return <ViroNode position={position} scale={[scale, scale, scale]}>
          <ViroText text={text} style={{ fontSize: 48 }} />
        </ViroNode>;
      }
      const Caption = ({ size }) => <ViroText text="c" scale={[size, size, size]} style={{ fontSize: 48 }} />;
      export default () => <ViroARScene>
        <Label text="default scale, readable" />
        <Label text="tiny" scale={0.02} />
        <ViroNode scale={[0.2, 0.2, 0.2]}><Label text="shrunk by the node around the use" /></ViroNode>
        <Caption size={0.3} />
        <ViroText text="helper" {...textBox(0.02)} style={{ fontSize: 48 }} />
        <ViroText text="helper, readable" {...textBox(0.1)} style={{ fontSize: 48 }} />
        <ViroText text="unreadable spread" {...props} style={{ fontSize: 10 }} />
      </ViroARScene>;`);
    const small = issues.filter((i) => i.kind === 'text_too_small');
    expect(small.map((i) => `L${i.line}`)).toEqual(['L5', 'L14']);
    expect(small[0]!.message).toContain('scale 0.02');
    expect(small[0]!.message).toContain('As placed by line 11.');
  });

  it('judges text at the distance the file puts it, or at 2 m when it does not say', async () => {
    const issues = await validate(`
      export default ({ p }) => <ViroARScene>
        <ViroText text="close" position={[0, -0.15, -0.4]} scale={[0.12, 0.12, 0.12]} style={{ fontSize: 14 }} />
        <ViroNode position={[0, 0, -2]} scale={[2, 2, 2]}>
          <ViroText text="far" position={[0, 0, -1]} scale={[0.05, 0.05, 0.05]} style={{ fontSize: 48 }} />
        </ViroNode>
        <ViroARPlaneSelector>
          <ViroText text="on a plane" position={[0, 0, -0.4]} scale={[0.12, 0.12, 0.12]} style={{ fontSize: 14 }} />
        </ViroARPlaneSelector>
        <ViroText text="unknown position" position={p} scale={[0.12, 0.12, 0.12]} style={{ fontSize: 14 }} />
      </ViroARScene>;`);
    expect(issues.filter((i) => i.kind === 'text_too_small').map((i) => `L${i.line}`)).toEqual(['L5', 'L8', 'L10']);
    expect(issues.find((i) => i.line === 5)!.message).toContain('about 4 m from the camera');
  });

  it.skipIf(!vendored)("sizes the kit's ViroUIText through its import, and leaves React Native's alone", async () => {
    const textIssues = async (tsx: string) => (await validate(tsx)).filter((i) => i.kind === 'text_too_small').map((i) => `${i.component} L${i.line}`);
    const scene = (imports: string, body: string, root = 'ViroARScene') => `${imports}\nexport default () => <${root}>${body}</${root}>;`;
    // The kit is read from viro's source as copied into vendor/examples/kit.
    expect(await textIssues(scene('import { ViroUIText } from "@reactvision/react-viro";', '<ViroNode position={[0, 0, -6]}><ViroUIText text="far" fontSize={20} /></ViroNode>'))).toEqual(['ViroUIText L2']);
    // Its components are not Viro elements the index lists, so they are not unknown components.
    expect((await validate(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroUICard position={[0, 0, -2.2]}><ViroUIText text="near" /></ViroUICard>'))).filter((i) => i.level === 'error')).toEqual([]);
    expect(await textIssues(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroUICard position={[0, 0, -2.2]}><ViroUIText text="near" /></ViroUICard>'))).toEqual([]);
    // The kit's ViroUICard takes one number as its scale.
    expect(await textIssues(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroUICard position={[0, 0, -2.2]} scale={0.5}><ViroUIText text="half" /></ViroUICard>'))).toEqual(['ViroUIText L2']);
    // readFrom scales the card for its distance: drawn for 2.2 m, it needs readFrom={4.4} at 4.4 m.
    expect(await textIssues(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroUICard position={[0, 0, -4.4]}><ViroUIText text="far" /></ViroUICard>'))).toEqual(['ViroUIText L2']);
    expect(await textIssues(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroUICard position={[0, 0, -4.4]} readFrom={4.4}><ViroUIText text="far" /></ViroUICard>'))).toEqual([]);
    expect(await textIssues(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroUICard position={[0, 0, -2.2]} readFrom={1.1}><ViroUIText text="near" /></ViroUICard>'))).toEqual(['ViroUIText L2']);
    expect(await textIssues(scene('import { ViroUIText as Label } from "@reactvision/react-viro";', '<ViroNode position={[0, 0, -3]}><Label text="x" /></ViroNode>', 'ViroScene'))).toEqual(['Label L2']);
    expect(await textIssues(scene('import { Text } from "react-native";', '<ViroNode position={[0, 0, -6]}><Text>hi</Text></ViroNode>'))).toEqual([]);
    // A print is read from about a metre when the file cannot say.
    expect(await textIssues(scene('import { ViroUICard, ViroUIText } from "@reactvision/react-viro";', '<ViroARImageMarker target="t"><ViroNode scale={[0.5, 0.5, 0.5]}><ViroUICard><ViroUIText text="on print" /></ViroUICard></ViroNode></ViroARImageMarker>'))).toEqual([]);
    // A shorthand fontSize is read like any other.
    expect(await textIssues(scene('const fontSize = 20;', '<ViroText text="s" position={[0, 0, -3]} scale={[0.1, 0.1, 0.1]} style={{ fontSize }} />'))).toEqual(['ViroText L2']);
  });

  it.skipIf(!vendored)("sizes the labels the kit's ViroUIButton and ViroUIDropdown draw through its Text", async () => {
    const textIssues = async (tsx: string) => (await validate(tsx)).filter((i) => i.kind === 'text_too_small').map((i) => `${i.component} L${i.line}`);
    const scene = (body: string) => `import { ViroUIButton, ViroUICard, ViroUIDropdown, ViroUIIconButton, ViroUITitle } from "@reactvision/react-viro";\nexport default () => <ViroARScene>${body}</ViroARScene>;`;
    expect(await textIssues(scene('<ViroUICard position={[0, 0, -2.2]}><ViroUIButton label="Go" onPress={() => {}} /></ViroUICard>'))).toEqual([]);
    // A title draws its text at 60: readable to 3 m, where the 48 labels reach 2.4 m.
    expect(await textIssues(scene('<ViroNode position={[0, 0, -2.7]}><ViroUITitle text="Go" /></ViroNode>'))).toEqual([]);
    expect(await textIssues(scene('<ViroNode position={[0, 0, -2.7]}><ViroUIButton label="Go" onPress={() => {}} /></ViroNode>'))).toEqual(['ViroUIButton L2']);
    expect(await textIssues(scene('<ViroNode position={[0, 0, -3.5]}><ViroUITitle text="Go" /></ViroNode>'))).toEqual(['ViroUITitle L2']);
    expect(await textIssues(scene('<ViroNode position={[0, 0, -9]}><ViroUIButton label="Go" onPress={() => {}} /></ViroNode>'))).toEqual(['ViroUIButton L2']);
    expect(await textIssues(scene('<ViroNode position={[0, 0, -9]}><ViroUIDropdown options={["a"]} value="a" onChange={() => {}} /></ViroNode>'))).toEqual(['ViroUIDropdown L2']);
    // An icon is not text.
    expect(await textIssues(scene('<ViroNode position={[0, 0, -9]}><ViroUIIconButton icon="plus" onPress={() => {}} /></ViroNode>'))).toEqual([]);
  });

  it('reads a kit of the project\'s own from the files it was sent', () => {
    const kit = `export const S = 0.2;\nexport function Text({ text, fontSize = 30 }: { text: string; fontSize?: number }) { return <ViroText text={text} scale={[S, S, S]} style={{ fontSize }} />; }`;
    const tsx = 'import { Text } from "../kit/ui-kit";\nexport default () => <ViroARScene><ViroNode position={[0, 0, -3]}><Text text="t" /></ViroNode></ViroARScene>;';
    const issues = (ctx?: LintContext) => lintScene(tsx, { listApi: () => rows, listFiles: () => ({ total: 0, rows: [] }), ...metaTable } as unknown as StarterDb, ctx).issues.filter((i) => i.kind === 'text_too_small');
    // fontSize 30 x 0.2 = 6, readable to 2.6 m: too small at 3 m. The shipped kit is not used for the project's own files.
    expect(issues({ path: 'scenes/A.tsx', files: { 'kit/ui-kit.tsx': kit } }).map((i) => i.line)).toEqual([2]);
    expect(issues({ path: 'scenes/A.tsx', files: {} })).toEqual([]);
  });

  it("holds text in a 3D scene to its wider view's numbers", async () => {
    const plaque = (root: string) => `export default () => <${root}>
        <ViroText text="plaque" position={[0, 0, -3]} scale={[0.145, 0.145, 0.145]} style={{ fontSize: 48 }} />
        <ViroText text="big plaque" position={[0, 0, -3]} scale={[0.215, 0.215, 0.215]} style={{ fontSize: 48 }} />
      </${root}>;`;
    expect(await validate(plaque('ViroARScene'))).toEqual([]);
    const issues = await validate(plaque('ViroScene'));
    expect(issues.map((i) => `${i.kind} L${i.line}`)).toEqual(['text_too_small L2']);
    expect(issues[0]!.message).toContain("in a 3D scene's wider view");
    expect(issues[0]!.suggestion).toContain('fontSize 48 needs scale 0.213 or more at 3 m');
    // A component with no scene root around it takes the 3D numbers only from a file with nothing of AR in it.
    const label = `const Label = () => <ViroText text="l" scale={[0.1, 0.1, 0.1]} style={{ fontSize: 48 }} />;`;
    expect(await validate(`${label}\nexport default Label;`)).toEqual([]);
    expect(kinds(await validate(`${label}\nexport default () => <ViroScene><ViroNode /></ViroScene>;`))).toEqual(['warning text_too_small scale']);
  });

  it('reports uvCoordinates that are not four flat numbers, whatever the stored type says', async () => {
    const issues = await validate(`
      const TILE = [0, 0, 4, 4] as any;
      const NESTED = [[0, 0, 4, 4]];
      export default () => <ViroARScene>
        <ViroQuad uvCoordinates={[[0, 0, 4, 4]]} />
        <ViroQuad uvCoordinates={NESTED} />
        <ViroQuad uvCoordinates={[0, 0, 4]} />
        <ViroQuad uvCoordinates={TILE} />
        <ViroQuad uvCoordinates={[0, 0, 4, 4]} />
        <ViroPolygon uvCoordinates={[[0, 0, 2, 2]]} />
      </ViroARScene>;`);
    expect(issues.map((i) => `${i.level} ${i.kind} L${i.line}`)).toEqual([
      'error invalid_value L5', 'error invalid_value L6', 'error invalid_value L7', 'error invalid_value L10',
    ]);
    expect(issues[0]!.message).toBe('<ViroQuad> uvCoordinates is a nested array; expected four numbers [u0, v0, u1, v1]');
    expect(issues[2]!.message).toContain('3 elements');
    expect(issues[0]!.suggestion).toContain('Android throws on the nested one');
  });

  it('reports a ViroPortal child that is not a Viro3DObject, which Android crashes on', async () => {
    const issues = await validate(`export default () => <ViroARScene>
        <ViroPortal>
          <ViroQuad />
        </ViroPortal>
        <ViroPortal>
          <Viro3DObject source={1} />
        </ViroPortal>
      </ViroARScene>;`);
    expect(issues.map((i) => `${i.level} ${i.kind} L${i.line}`)).toEqual(['error invalid_child L3']);
    expect(issues[0]!.suggestion).toContain('Make the window a Viro3DObject');
  });

  it('reports an emissionBurst written as one burst, which Android crashes on', async () => {
    const issues = await validate(`
      const SPAWN = { emissionBurst: { time: 0, min: 1, max: 2 } };
      export default () => <ViroARScene>
        <ViroParticleEmitter spawnBehavior={{ maxParticles: 10, emissionBurst: { time: 0, min: 20, max: 24 } }} />
        <ViroParticleEmitter spawnBehavior={SPAWN} />
        <ViroParticleEmitter spawnBehavior={{ emissionBurst: [{ time: 0, min: 20, max: 24 }] }} />
      </ViroARScene>;`);
    expect(issues.map((i) => `${i.level} ${i.kind} L${i.line}`)).toEqual(['error invalid_value L4', 'error invalid_value L5']);
    expect(issues[0]!.message).toContain('emissionBurst is one burst');
    expect(issues[0]!.suggestion).toContain('Android crashes');
  });

  it('warns about a written fontSize too small to stay sharp, and a height under one line', async () => {
    const issues = await validate(`export default () => <ViroARScene>
        <ViroText text="Level 1" width={0.8} height={0.15} style={{ fontSize: 10 }} />
        <ViroText text="clipped" width={6} height={0.3} scale={[0.15, 0.15, 0.15]} style={{ fontSize: 48 }} />
        <ViroText text="sharp" width={6} height={0.7} scale={[0.15, 0.15, 0.15]} style={{ fontSize: 48 }} />
        <ViroText text="default size" />
      </ViroARScene>;`);
    // The fixture's ViroText lists no width or height, so those come back as unknown props too.
    const text = issues.filter((i) => i.kind.startsWith('text_'));
    expect(text.map((i) => `${i.kind} L${i.line}`)).toEqual(['text_low_resolution L2', 'text_clipped L3']);
    expect(text[0]!.suggestion).toContain('fontSize 40 to 60');
    expect(text[1]!.message).toContain('less than one line at fontSize 48 (0.48 before scale)');
  });

  it('warns about a scale-built collider, a thin static box and a constant velocity', async () => {
    const issues = await validate(`export default ({ thrown }) => <ViroARScene>
      <ViroBox scale={[0.65, 0.01, 1.15]} physicsBody={{ type: 'Static' }} />
      <ViroBox width={0.65} height={0.01} length={1.15} physicsBody={{ type: 'Kinematic' }} />
      <ViroSphere radius={0.1} physicsBody={{ type: 'Dynamic', velocity: thrown ? [0, 0, -3.2] : [0, 0, 0] }} />
      <ViroBox width={0.65} height={0.1} length={1.15} scale={[1, 0.1, 1]} physicsBody={{ type: 'Static' }} />
    </ViroARScene>;`);
    expect(issues.map((i) => `${i.level} ${i.kind} L${i.line}`)).toEqual([
      'warning scaled_physics_collider L2',
      'warning thin_physics_box L3',
      'warning constant_physics_velocity L4',
      'warning scaled_physics_collider L5',
    ]);
    expect(issues[0]!.message).toContain('core on that axis is -0.035 m');
    expect(issues[2]!.suggestion).toContain('setVelocity or applyImpulse');
  });

  it('leaves well-built physics alone', async () => {
    expect(await validate(`export default () => <ViroARScene>
      <ViroBox width={0.65} height={0.05} length={1.15} physicsBody={{ type: 'Static' }} />
      <ViroBox scale={[0.65, 0.01, 1.15]} physicsBody={{ type: 'Static', shape: { type: 'Box', params: [0.65, 0.05, 1.15] } }} />
      <Viro3DObject source={m} scale={[0.01, 0.01, 0.01]} physicsBody={{ type: 'Dynamic' }} />
      <ViroBox width={0.01} height={0.01} length={0.01} physicsBody={{ type: 'Dynamic', velocity: [0, 0, 0] }} />
      <ViroBox physicsBody={{ type: 'Static', velocity: [0, 0, -1] }} />
      <ViroNode scale={[0.01, 0.01, 0.01]} physicsBody={{ type: 'Dynamic', mass: 1 }}><Viro3DObject source={m} /></ViroNode>
      <ViroSphere radius={1} scale={[0.05, 0.05, 0.05]} physicsBody={{ type: 'Dynamic', mass: 1 }} />
      <ViroBox width={10} height={10} length={10} scale={[0.05, 0.05, 0.05]} physicsBody={{ type: 'Static' }} />
      <ViroBox scale={[0.65, 0.1, 1.15]} physicsBody={{ type: 'Static' }} />
    </ViroARScene>;`)).toEqual([]);
  });

  it('warns once when every lit material in createMaterials is a flat colour', async () => {
    const issues = await validate(`const wood = { lightingModel: 'PBR', diffuseColor: '#8a5a2b', roughness: 0.7 };
      ViroMaterials.createMaterials({
        table: wood,
        cube: { diffuseColor: '#2E86AB' },
        panel: { lightingModel: 'Constant', diffuseColor: '#000000aa' },
      });
      export default () => <ViroARScene />;`);
    expect(issues.map((i) => `${i.kind} L${i.line}`)).toEqual(['materials_untextured L2']);
    expect(issues[0]!.message).toContain('(table, cube)');
    expect(issues[0]!.suggestion).toContain('surface("wood-floor")');
  });

  it('warns about a literal materials name the file never creates, and only when it can read every name', async () => {
    const names = async (src: string) => (await validate(src)).filter((i) => i.kind === 'unknown_material_name').map((i) => `${i.component} L${i.line} ${i.suggestion}`);
    const create = `ViroMaterials.createMaterials({ floor: { diffuseTexture: 1 }, 'wall': { diffuseTexture: 1 } });`;
    expect(await names(`${create}
      const M = ['floor'];
      export default () => <ViroARScene><ViroBox materials={['flor']} /><ViroQuad materials={M} /><ViroSphere materials="wall" />
        <ViroBox materials={['viroUIHit', pick(), \`wall\${1}\`]} /><ViroBox materials={['flor']} /></ViroARScene>;`)).toEqual(['ViroBox L3 Did you mean "floor"?']);
    // Nothing is created here, the names are built, or another file may create them.
    expect(await names(`export default () => <ViroBox materials={['floor']} />;`)).toEqual([]);
    expect(await names(`ViroMaterials.createMaterials(build());\nexport default () => <ViroBox materials={['floor']} />;`)).toEqual([]);
    expect(await names(`ViroMaterials.createMaterials({ [k]: {} });\nexport default () => <ViroBox materials={['floor']} />;`)).toEqual([]);
    expect(await names(`import './materials';\n${create}\nexport default () => <ViroBox materials={['roof']} />;`)).toEqual([]);
  });

  it('does not ask a see-through material for a texture', async () => {
    expect(await validate(`const GLASS = 0.3;
      ViroMaterials.createMaterials({
        glass: { lightingModel: 'PBR', diffuseColor: '#ffffff', alpha: GLASS },
        tint: { diffuseColor: '#88ccff40' },
        short: { diffuseColor: '#8cf8' },
        haze: { diffuseColor: 'rgba(255, 255, 255, 0.25)' },
        glow: { diffuseColor: '#ffaa00', blendMode: 'Add' },
      });
      export default () => <ViroARScene />;`)).toEqual([]);
    const solid = await validate(`ViroMaterials.createMaterials({
        a: { diffuseColor: '#88ccffff', alpha: 1, blendMode: 'Alpha' },
        b: { diffuseColor: 'rgba(0, 0, 0, 1)' },
        c: { diffuseColor: '#8cff' },
      });`);
    expect(solid.map((i) => i.message.match(/\((.*)\)/)?.[1])).toEqual(['a, b, c']);
  });

  it('reads materials built by an in-file helper, and spreads of it', async () => {
    const flat = await validate(`const pbr = (diffuseColor: string, roughness: number) => ({ lightingModel: "PBR" as const, diffuseColor, roughness });
      ViroMaterials.createMaterials({ sand: pbr('#e6d29a', 0.95), sea: { ...pbr('#2f8fb8', 0.25), cullMode: 'None' }, sky: { lightingModel: 'Constant', diffuseColor: '#9fd6f2' } });`);
    expect(flat.map((i) => i.message.match(/\((.*)\)/)?.[1])).toEqual(['sand, sea']);
    expect(await validate(`const pbr = (color: number) => ({ lightingModel: 'PBR' as const, diffuseTexture: color });
      ViroMaterials.createMaterials({ floor: pbr(require('./oak.jpg')), ball: { diffuseColor: '#f00' } });`)).toEqual([]);
  });

  it('leaves materials alone when one is textured, procedural, unlit or built by a helper', async () => {
    expect(await validate(`ViroMaterials.createMaterials({
        floor: { lightingModel: 'PBR', diffuseTexture: require('./assets/textures/oak/color.jpg') },
        ball: { lightingModel: 'PBR', diffuseColor: '#ff0000' },
      });
      ViroMaterials.createMaterials({ glow: { diffuseColor: '#fff', shaderModifiers: { surface: { body: '' } } }, tile: { diffuseColor: '#ccc' } });
      ViroMaterials.createMaterials({ hud: { lightingModel: 'Constant', diffuseColor: '#111' } });
      ViroMaterials.createMaterials({ wall: pbr(color, normal, arm), trim: { diffuseColor: '#333' } });
      ViroMaterials.createMaterials({ baize: { ...surface('felt'), diffuseColor: '#2E7D32' }, rim: { diffuseColor: '#333' } });
      export default () => <ViroARScene />;`)).toEqual([]);
    expect((await validate(`ViroMaterials.createMaterials({ tv: { lightingModel: 'PBR', diffuseColor: '#111', emissionTexture: require('./screen.png') }, stand: { diffuseColor: '#333' } });
      ViroMaterials.createMaterials({ chrome: { lightingModel: 'PBR', diffuseColor: '#ccc', reflectiveTexture: 'env' }, base: { diffuseColor: '#333' } });`)).filter((i) => i.kind === 'materials_untextured')).toEqual([]);
  });

  it.skipIf(!vendored)('reports imports, material keys and animation properties Viro does not have', async () => {
    // The UI kit's names are read from the kit, so they pass before the index has them.
    const issues = await validate(`import { ViroARScene, ViroCylinder, useGameloop, ViroMaterials as M, ViroUI, ViroUICard, type ViroUITone } from '@reactvision/react-viro';
      import { Something } from './local';
      ViroMaterials.createMaterials({
        wood: { lightingModel: 'PBR', diffuseColor: '#8a5a2b', roughnes: 0.7, transparency: 0.5, diffuseTexture: require('./oak.jpg'), DiffuseColor: '#fff', transparencyMode: 'RGBZero', shaderUniforms: [] },
      });
      ViroAnimations.registerAnimations({
        pop: { properties: { scaleX: 1.2, positonX: 1 }, duration: 200, loop: true },
        chain: [['pop']],
      });
      export default () => <ViroARScene />;`);
    expect(issues.filter((i) => i.level === 'error').map((i) => `${i.kind} ${i.prop} L${i.line}`)).toEqual([
      'unknown_export ViroCylinder L1',
      'unknown_export useGameloop L1',
      'unknown_material_key roughnes L4',
      'unknown_material_key transparency L4',
      'unknown_animation_property loop L7',
      'unknown_animation_property properties.positonX L7',
    ]);
    const byProp = Object.fromEntries(issues.map((i) => [i.prop, i.suggestion]));
    expect(byProp['useGameloop']).toBe('Did you mean "useGameLoop"?');
    expect(byProp['roughnes']).toBe('Did you mean "roughness"?');
    expect(byProp['properties.positonX']).toBe('Did you mean "properties.positionX"?');
    expect(byProp['transparency']).toContain('Its keys include lightingModel');
  });

  it('points style keys written as props to style, and a light prop on a mesh to what meshes use', async () => {
    const issues = await validate(`export default () => <ViroARScene>
        <ViroText text="Score" textAlign="center" />
        <ViroSphere castsShadow />
      </ViroARScene>;`);
    const hint = Object.fromEntries(issues.filter((i) => i.kind === 'unknown_prop').map((i) => [i.prop, i.suggestion]));
    expect(hint['textAlign']).toBe('It is a style key: style={{ textAlign: ... }}.');
    expect(hint['castsShadow']).toContain('castsShadow is a light prop');
  });

  it('skips the name checks when the index has no lists for them', async () => {
    const bare = validator({ db: { prepare: () => ({ get: () => undefined }) } });
    expect((await bare(`import { ViroCylinder } from '@reactvision/react-viro';
      ViroMaterials.createMaterials({ a: { transparency: 1 } });`)).filter((i) => i.kind.startsWith('unknown_'))).toEqual([]);
  });

  // develop can deploy before production's knowledge DB is rebuilt.
  it('runs against an index built before the alias table, open schemas and web rows, and never throws', async () => {
    const scene = `export default () => <ViroARScene>
      <ViroBox scale="0.5" bogus={1} />
      <ViroController onClick={() => {}} />
      <ViroARPlaneSelector />
    </ViroARScene>;`;
    for (const db of [{}, { db: { prepare: () => { throw new Error('no such table: metadata'); } } }, { db: { prepare: () => ({ get: () => undefined }) } }]) {
      const r = await validator(db).run(scene);
      expect(kinds(r.structuredContent?.issues as Issue[])).toEqual(['error unknown_prop bogus', 'error unknown_prop onClick', 'warning unwired_plane_selector']);
      expect(r.structuredContent?.index_note).toContain('built before value checks were added');
      expect(r.content[0]!.text).toContain('built before value checks were added');
    }
    expect((await validate.run('export default () => <ViroBox />;')).structuredContent?.index_note).toBeUndefined();
  });
});
