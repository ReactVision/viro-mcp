import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';
import { registerSceneTools, sceneNavigatorsIn, stripComponentPrefix, unknownComponentsIn } from '../src/tools/scene.js';
import type { StarterDb } from '../src/db.js';

/** One captured `registerTool` call; the stub server below records these. */
interface RegisteredTool {
  cfg: { inputSchema: z.ZodTypeAny };
  handler: (args: Record<string, unknown>) => Promise<{
    content: { type: string; text: string }[];
    structuredContent?: {
      errors?: number;
      issues?: { kind: string; line: number; column?: number; message: string }[];
      assets?: {
        local: { path: string; line: number; kind: string }[];
        remote: { uri: string; line: number }[];
      };
      platform_support?: {
        features_used: string[];
        reports: { platform: string; unsupported: { feature: string; reasons: { reason: string; line: number }[] }[] }[];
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

// Which navigators a scene mounts, and which it merely references.
describe('sceneNavigatorsIn', () => {
  it('finds the mounted AR navigator and its identifier', () => {
    const r = sceneNavigatorsIn(`
      import { ViroARSceneNavigator } from '@reactvision/react-viro';
      export default () => <ViroARSceneNavigator initialScene={{ scene: Scene }} />;
    `);
    expect(r.mounted).toEqual(['ViroARSceneNavigator']);
    expect(r.referenced.has('ViroARSceneNavigator')).toBe(true);
  });

  it('reports a 3D navigator as mounted with AR absent', () => {
    const r = sceneNavigatorsIn(`
      import { Viro3DSceneNavigator } from '@reactvision/react-viro';
      export default () => <Viro3DSceneNavigator initialScene={{ scene: Scene }} />;
    `);
    expect(r.mounted).toEqual(['Viro3DSceneNavigator']);
    expect(r.referenced.has('ViroARSceneNavigator')).toBe(false);
  });

  it('finds nothing in a scene that only mounts components', () => {
    const r = sceneNavigatorsIn(`
      import { ViroARScene, ViroDirectionalLight } from '@reactvision/react-viro';
      export default () => (
        <ViroARScene><ViroDirectionalLight color="#fff" direction={[0, -1, 0]} /></ViroARScene>
      );
    `);
    expect(r.mounted).toEqual([]);
    expect(r.referenced.size).toBe(0);
  });

  it('counts an aliased navigator as referenced even though the tag differs', () => {
    const r = sceneNavigatorsIn(`
      import { ViroARSceneNavigator } from '@reactvision/react-viro';
      const Nav = ViroARSceneNavigator;
      export default () => <Nav initialScene={{ scene: Scene }} />;
    `);
    expect(r.mounted).toEqual([]);
    expect(r.referenced.has('ViroARSceneNavigator')).toBe(true);
  });
});

// The failure this exists for: an agent wrote <ViroCylinder>, which has never
// existed on any platform. Only this server holds the component index, so only
// it can tell an invented component from a real one.
describe('unknownComponentsIn', () => {
  const db = {
    listApi: () =>
      ['ViroBox', 'ViroSphere', 'ViroGeometry', 'ViroARScene'].map((name) => ({
        path: `components/${name}.tsx`,
        props_json: null,
        events_json: null,
      })),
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

    it('reports none for valid scenes, including unresolved imports and undeclared names', async () => {
      const scenes = [
        "import { Thing } from './missing';\nexport default () => <ViroARScene><ViroBox onClick={undeclared} /><Thing /></ViroARScene>;",
        "import { ViroARSceneNavigator } from '@reactvision/react-viro';\nexport default () => <ViroARSceneNavigator initialScene={{ scene: Scene }} />;",
        'const ViroCard = () => <ViroBox />;\nexport default () => <><ViroCard /><ViroCylinder /></>;',
        "export default () => <>\n  <Viro3DObject source={require('./res/robot.glb')} type=\"GLB\" />\n  <ViroImage source={{ uri: 'https://example.com/poster.png' }} />\n</>;",
        '<ViroBox />',
      ];
      for (const tsx of scenes) expect(await parseErrors(tsx), tsx).toEqual([]);
    });
  });
});

// The checks behind an unplayable AR bowling scene: values of the wrong shape,
// props from another renderer, and scenes that validate but do not behave.
describe('validate_scene open schemas and web-only props', () => {
  type Issue = { level: string; kind: string; prop?: string; line: number; message: string; suggestion?: string };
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
    },
  };
  const metaTable = {
    prepare: () => ({ get: (key: string) => (key in meta ? { value: JSON.stringify(meta[key]) } : undefined) }),
  };

  const validator = (db: unknown) => {
    let tool: { cfg: { inputSchema: z.ZodTypeAny }; handler: RegisteredTool['handler'] } | undefined;
    const server = {
      registerTool: (name: string, cfg: { inputSchema: z.ZodTypeAny }, handler: RegisteredTool['handler']) => {
        if (name === 'reactviro_validate_scene') tool = { cfg, handler };
      },
    } as unknown as McpServer;
    registerSceneTools(server, { listApi: () => rows, listFiles: () => ({ total: 0, rows: [] }), ...(db as object) } as unknown as StarterDb);
    return async (tsx: string) => {
      const r = await tool!.handler(tool!.cfg.inputSchema.parse({ tsx, platforms: [] }) as Record<string, unknown>);
      return (r.structuredContent?.issues ?? []) as Issue[];
    };
  };
  const validate = validator({ db: metaTable });
  const kinds = (issues: Issue[]) => issues.map((i) => `${i.level} ${i.kind}${i.prop ? ` ${i.prop}` : ''}`);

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

  // develop can deploy before production's knowledge DB is rebuilt.
  it('runs against an index built before the open schemas and web rows, and never throws', async () => {
    const scene = `export default () => <ViroARScene>
      <ViroBox scale="0.5" bogus={1} />
      <ViroController onClick={() => {}} />
      <ViroARPlaneSelector />
    </ViroARScene>;`;
    for (const db of [{}, { db: { prepare: () => { throw new Error('no such table: metadata'); } } }, { db: { prepare: () => ({ get: () => undefined }) } }]) {
      const issues = await validator(db)(scene);
      expect(kinds(issues)).toEqual(['error unknown_prop bogus', 'error unknown_prop onClick']);
    }
  });
});
