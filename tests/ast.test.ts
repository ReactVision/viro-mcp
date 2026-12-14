/**
 * Tests for the AST extractor (indexer/ast.ts).
 *
 * These cover the four main component shapes we encounter in ReactViro:
 *   1. Type alias Props (`type ViroXProps = { ... }`)
 *   2. Interface Props
 *   3. Intersection types (`type Props = ViewProps & { ... }`)
 *   4. Files with no Props at all (extraction should return null)
 *
 * Plus malformed source that must not crash the extractor.
 */
import { describe, it, expect } from 'vitest';
import { extractApi, extractExportedNames, extractNamedType, extractTypeAliases, classExtendsIdentifier } from '../indexer/ast.js';
import ts from 'typescript';

describe('extractApi', () => {

  it('extracts props + events from a type alias with JSDoc + @since', () => {
    const src = `
      import React, { Component } from 'react';
      type ViroBoxProps = {
        /** Size of the box along each axis (meters). */
        width?: number;
        /** Whether the box is interactable. @since 2.40.0 */
        canClick?: boolean;
        onClick?: (position: number[], source: string) => void;
      };
      export class ViroBox extends Component<ViroBoxProps> {}
    `;
    const api = extractApi(src, 'ViroBox.tsx');
    expect(api).not.toBeNull();
    expect(api!.props_type).toBe('ViroBoxProps');
    expect(api!.props.map(p => p.name).sort()).toEqual(['canClick', 'width']);
    const canClick = api!.props.find(p => p.name === 'canClick')!;
    expect(canClick.since).toBe('2.40.0');
    expect(canClick.description).toMatch(/interactable/);
    expect(api!.events.map(e => e.name)).toEqual(['onClick']);
    expect(api!.events[0]!.signature).toContain('=> void');
  });

  it('extracts from an interface declaration', () => {
    const src = `
      interface ViroSphereProps {
        /** Radius in meters. */
        radius?: number;
        position?: [number, number, number];
        onLoadEnd?: () => void;
      }
      export class ViroSphere extends Component<ViroSphereProps> {}
    `;
    const api = extractApi(src, 'ViroSphere.tsx');
    expect(api).not.toBeNull();
    expect(api!.props_type).toBe('ViroSphereProps');
    expect(api!.props.map(p => p.name).sort()).toEqual(['position', 'radius']);
    expect(api!.events.map(e => e.name)).toEqual(['onLoadEnd']);
  });

  it('adds the listed React Native view props for a `ViewProps &` intersection', () => {
    const src = `
      type Props = ViewProps & {
        /** Texture source. */
        source?: any;
        width?: number;
        onError?: (event: any) => void;
      };
      export class ViroImage extends Component<Props> {}
    `;
    const api = extractApi(src, 'ViroImage.tsx');
    expect(api).not.toBeNull();
    const names = api!.props.map(p => p.name);
    expect(names.slice(0, 2)).toEqual(['source', 'width']);
    expect(names).toEqual(expect.arrayContaining(['style', 'testID', 'pointerEvents', 'accessibilityLabel', 'id']));
    expect(api!.props.find(p => p.name === 'style')!.type).toBe('ViewProps["style"]');
    expect(api!.events.map(e => e.name)).toEqual(['onError', 'onLayout']);
    expect(api!.open).toBeUndefined();
  });

  it('follows the first argument of Omit, Pick and Partial', () => {
    for (const wrapped of ['Omit<ViewProps, "onClick">', 'Pick<ViewProps, "style">', 'Partial<ViewProps>']) {
      const api = extractApi(`type Props = ${wrapped} & { radius?: number };`, 'ViroThing.tsx')!;
      expect(api.props.map(p => p.name), wrapped).toContain('style');
      expect(api.open, wrapped).toBeUndefined();
    }
  });

  it('follows the names in interface heritage', () => {
    const api = extractApi(`interface Props extends ViewProps { radius?: number }`, 'ViroThing.tsx')!;
    expect(api.props.map(p => p.name)).toEqual(expect.arrayContaining(['radius', 'style']));
    expect(api.open).toBeUndefined();
  });

  it('marks the schema open for a reference it cannot resolve', () => {
    for (const src of [
      'type Props = ViroWebNodeProps & { radius?: number };',
      'interface Props extends SomethingElse { radius?: number }',
      'type Props = React.PropsWithChildren<{}> & { radius?: number };',
      'type Props = { radius?: number; [key: string]: unknown };',
    ]) {
      const api = extractApi(src, 'ViroThing.tsx');
      expect(api?.open, src).toBe(true);
      expect(api?.props.map(p => p.name) ?? [], src).not.toContain('style');
    }
  });

  it('returns null when no Props declaration is present', () => {
    const src = `
      export const VIRO_VERSION = '2.55.0';
      export function helper() {}
    `;
    expect(extractApi(src, 'Constants.tsx')).toBeNull();
  });

  it('does not throw on malformed source — returns either null or partial data', () => {
    const src = `
      type Props = {
        name: string
        age??
      };
    `;
    expect(() => extractApi(src, 'Broken.tsx')).not.toThrow();
  });

  it('respects the file basename when choosing between competing Props types', () => {
    // Two Props types: a generic one and a basename-matching one.
    // The basename match should win.
    const src = `
      type SomeOtherProps = { foo?: string };
      type ViroExampleProps = { bar?: number };
      export class ViroExample extends Component<ViroExampleProps> {}
    `;
    const api = extractApi(src, 'ViroExample.tsx');
    expect(api).not.toBeNull();
    expect(api!.props_type).toBe('ViroExampleProps');
    expect(api!.props.map(p => p.name)).toEqual(['bar']);
  });

  it('treats `on...` prop names as events, others as props', () => {
    const src = `
      type ViroFooProps = {
        position?: [number, number, number];
        onClick?: () => void;
        onHover?: (isHovering: boolean) => void;
        onceLoaded?: boolean;  // does NOT match onX naming convention strictly
      };
      export class ViroFoo extends Component<ViroFooProps> {}
    `;
    const api = extractApi(src, 'ViroFoo.tsx')!;
    expect(api.events.map(e => e.name).sort()).toEqual(['onClick', 'onHover']);
    expect(api.props.map(p => p.name).sort()).toEqual(['onceLoaded', 'position']);
  });

  // Regression coverage for the real bug reactviro_validate_scene shipped
  // with: every Viro component's common props (position, materials, onClick,
  // ...) arrive via `class X extends ViroBase<T>` (ViroBase's OWN heritage is
  // `extends React.Component<ViroBaseProps & T>`), not via `interface`
  // inheritance — which findPropsType/getMembers deliberately don't follow.
  // A component with no own props at all (`extends ViroBase<{}>`, e.g. the
  // real ViroBox/ViroNode) got null from extractApi and vanished from the
  // component index entirely, reported as an unknown component.
  describe('classExtendsIdentifier', () => {
    it('detects a direct extends of the named identifier', () => {
      const src = `export class ViroBox extends ViroBase<{}> {}`;
      const sf = ts.createSourceFile('x.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      expect(classExtendsIdentifier(sf, 'ViroBase')).toBe(true);
    });

    it('returns false for classes extending something else', () => {
      const src = `export class Thing extends Component<{}> {}`;
      const sf = ts.createSourceFile('x.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      expect(classExtendsIdentifier(sf, 'ViroBase')).toBe(false);
    });
  });

  describe('extractNamedType', () => {
    it('extracts a specifically-named type even when it is not the first Props-like type in the file', () => {
      const src = `
        export type ViroCommonProps = { opacity?: number; onClick?: () => void; };
        export type ViroObjectProps = { position?: [number, number, number]; materials?: string[]; };
      `;
      // findPropsType's heuristic would only ever find the FIRST "*Props"
      // type in a file — extractNamedType must reach the second one directly.
      const result = extractNamedType(src, 'ViroCommonProps.ts', 'ViroObjectProps');
      expect(result).not.toBeNull();
      expect(result!.props.map(p => p.name).sort()).toEqual(['materials', 'position']);
    });

    it('returns null when the named type does not exist', () => {
      const src = `export type Foo = { bar?: number };`;
      expect(extractNamedType(src, 'x.ts', 'DoesNotExist')).toBeNull();
    });

    it('adds the view props for ViroCommonProps\' Omit<ViewProps, "onClick">', () => {
      const src = `export type ViroCommonProps = Omit<ViewProps, "onClick"> & { opacity?: number; onClick?: () => void; };`;
      const result = extractNamedType(src, 'ViroCommonProps.ts', 'ViroCommonProps')!;
      expect(result.props.map(p => p.name)).toEqual(expect.arrayContaining(['opacity', 'style', 'testID']));
      expect(result.events.map(e => e.name)).toEqual(['onClick', 'onLayout']);
    });
  });

  describe('extractApi with common props/events (ViroBase merge)', () => {
    const common = {
      ViroCommonProps: {
        props: [{ name: 'opacity', type: 'number', optional: true }],
        events: [{ name: 'onClick', signature: '() => void' }],
      },
      ViroObjectProps: {
        props: [{ name: 'position', type: '[number, number, number]', optional: true }],
        events: [],
      },
    };

    it('merges common props/events into a ViroBase subclass that also has its own props', () => {
      const src = `
        type Props = { radius?: number; };
        export class ViroSphere extends ViroBase<Props> {}
      `;
      const api = extractApi(src, 'ViroSphere.tsx', common);
      expect(api).not.toBeNull();
      expect(api!.props.map(p => p.name).sort()).toEqual(['opacity', 'position', 'radius']);
      expect(api!.events.map(e => e.name)).toEqual(['onClick']);
      expect(api!.props_type).toBe('Props & ViroBaseProps');
    });

    it('returns common props alone for a ViroBase subclass with no own props (e.g. real ViroBox/ViroNode)', () => {
      const src = `export class ViroBox extends ViroBase<{}> {}`;
      const api = extractApi(src, 'ViroBox.tsx', common);
      expect(api).not.toBeNull();
      expect(api!.props.map(p => p.name)).toEqual(['opacity', 'position']);
      expect(api!.events.map(e => e.name)).toEqual(['onClick']);
    });

    it('does NOT merge common props into a class that does not extend ViroBase', () => {
      const src = `
        type Props = { text?: string; };
        export class NotAViroComponent extends Component<Props> {}
      `;
      const api = extractApi(src, 'NotAViroComponent.tsx', common);
      expect(api).not.toBeNull();
      expect(api!.props.map(p => p.name)).toEqual(['text']);
    });

    it('merges both halves into a props type that names them without extending ViroBase (ViroButton)', () => {
      const src = `
        type Props = ViroCommonProps & ViroObjectProps & { source?: any; };
        export class ViroButton extends React.Component<Props> {}
      `;
      const api = extractApi(src, 'ViroButton.tsx', common)!;
      expect(api.props.map(p => p.name)).toEqual(['source', 'opacity', 'position']);
      expect(api.events.map(e => e.name)).toEqual(['onClick']);
      expect(api.open).toBeUndefined();
    });

    it('merges only ViroObjectProps when that is the only one named (ViroParticleEmitter)', () => {
      const src = `
        type Props = ViroObjectProps & { duration?: number; };
        export class ViroParticleEmitter extends React.Component<Props> {}
      `;
      const api = extractApi(src, 'ViroParticleEmitter.tsx', common)!;
      expect(api.props.map(p => p.name)).toEqual(['duration', 'position']);
      expect(api.events).toEqual([]);
    });

    it('merges both halves for a reference to ViroBaseProps', () => {
      const api = extractApi(`type Props = ViroBaseProps & { duration?: number; };`, 'ViroThing.tsx', common)!;
      expect(api.props.map(p => p.name)).toEqual(['duration', 'opacity', 'position']);
    });

    it('marks the schema open when a named half was not resolved', () => {
      const api = extractApi(`type Props = ViroObjectProps & { duration?: number; };`, 'ViroThing.tsx')!;
      expect(api.props.map(p => p.name)).toEqual(['duration']);
      expect(api.open).toBe(true);
    });

    it('lets a component\'s own prop win over a same-named common one', () => {
      const src = `
        type Props = { position?: string; };
        export class Weird extends ViroBase<Props> {}
      `;
      const api = extractApi(src, 'Weird.tsx', common)!;
      const position = api.props.filter(p => p.name === 'position');
      expect(position).toHaveLength(1);
      expect(position[0]!.type).toBe('string'); // the own declaration, not common's
    });
  });

});

describe('extractTypeAliases', () => {
  it('reads an object alias written as a union of objects, intersected with another', () => {
    const src = `
      export type ViroPhysicsBodyShape = (
        | { type: "Box" | "Sphere"; params: number[] }
        | { type: "Compound"; params?: number[] }
      ) & { children?: ViroPhysicsBodyShapeChild[] };
      export type Mixed = { a: number } | { a: string };
    `;
    expect(extractTypeAliases(src, 'ViroUtils.ts')).toEqual({
      ViroPhysicsBodyShape: { kind: 'object', members: { type: '"Box" | "Sphere" | "Compound"', params: 'number[]', children: 'ViroPhysicsBodyShapeChild[]' } },
      Mixed: { kind: 'object', members: {} },
    });
  });

  it('keeps exported 3-number tuples, string-literal unions and object types', () => {
    const src = `
      export type Viro3DPoint = [
        number, // x
        number, // y
        number // z
      ];
      export type ViroPhysicsBodyType = "Dynamic" | "Kinematic" | "Static";
      export type ViroPhysicsBody = { type: ViroPhysicsBodyType; mass?: number; };
      export type Viro2DPoint = [number, number];
      export type ViroSource = ImageSourcePropType;
      type Internal = "a" | "b";
    `;
    expect(extractTypeAliases(src, 'ViroUtils.ts')).toEqual({
      Viro3DPoint: { kind: 'tuple3' },
      ViroPhysicsBodyType: { kind: 'enum', values: ['Dynamic', 'Kinematic', 'Static'] },
      ViroPhysicsBody: { kind: 'object', members: { type: 'ViroPhysicsBodyType', mass: 'number' } },
    });
  });

  it('returns an empty table for malformed source', () => {
    expect(() => extractTypeAliases('export type = [number,', 'Broken.ts')).not.toThrow();
  });
});

describe('extractExportedNames', () => {
  it('lists named, renamed and declared exports, types included', () => {
    const src = `export { ViroBox, ViroNode as Node } from './components';
      export type { ViroMaterial } from './components/Material';
      export const VERSION = '1';
      export function useGameLoop() {}
      export class ViroThing {}
      export type Alias = number;
      const hidden = 1;
      export * as Studio from './studio';`;
    expect(extractExportedNames(src, 'index.ts')).toEqual(['Alias', 'Node', 'Studio', 'VERSION', 'ViroBox', 'ViroMaterial', 'ViroThing', 'useGameLoop']);
  });

  it('gives up on export *, whose names it cannot list', () => {
    expect(extractExportedNames(`export { A } from './a';\nexport * from './b';`, 'index.ts')).toBeNull();
  });
});
