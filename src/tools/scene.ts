/**
 * scene.ts: scene validation and analysis tools.
 *
 * Tools:
 *   - reactviro_validate_scene         Lint a TSX snippet against the
 *                                      AST-extracted component schemas
 *                                      and the platform-support matrix
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import ts from 'typescript';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, dirname, posix, sep } from 'path';
import { fileURLToPath } from 'url';
import { config } from '../../config.js';
import type { StarterDb } from '../db.js';
import { unknownArgument, whenMissing } from './shared.js';
import { loadTraps } from './diagnose.js';

const P = config.toolPrefix;

const PLATFORM_VALUES = ['ios', 'android', 'quest', 'visionos'] as const;
type Platform = (typeof PLATFORM_VALUES)[number];

// Argument-error text for the two tools whose observed -32602s were a caller
// guessing a name this server cannot honour. A wrong name that is a plain
// rename is repaired at the transport seam (tools/argAliases.ts); `path` and
// `components` are not renames, so the zod message is the only place left to
// say what to send instead. The SDK surfaces these verbatim in the -32602.
const CANNOT_READ_FILES =
  'This server runs remotely and cannot read your filesystem: read the file yourself and pass its contents.';
const TSX_REQUIRED = `Pass the scene source itself as \`tsx\`. ${CANNOT_READ_FILES}`;

interface ExtractedProp { name: string; type: string; optional: boolean; description?: string; since?: string; default?: string }
interface ExtractedEvent { name: string; signature: string; description?: string }

interface PlatformMatrix {
  platforms: string[];
  platform_labels: Record<string, string>;
  features: { feature: string; support: Record<string, boolean>; notes: string }[];
}

interface ComponentFeatureMap {
  components: Record<string, string[]>;
  props:      Record<string, string[]>;
  /** Studio scene features ("function:TAKE_PHOTO", "image_trigger", "gaze_binding") -> matrix rows. */
  studio?:    Record<string, string[] | string>;
}

// ─── Static data loaders ──────────────────────────────────────────────────────

function dataDir(): string[] {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  return [
    join(__dirname, '..', '..', '..', 'data'),
    join(__dirname, '..', '..', 'data'),
  ];
}

function loadJson<T>(name: string): T | null {
  for (const d of dataDir()) {
    const p = join(d, name);
    if (existsSync(p)) {
      try { return JSON.parse(readFileSync(p, 'utf-8')) as T; } catch { return null; }
    }
  }
  return null;
}

let matrixCache: PlatformMatrix | null = null;
function getMatrix(): PlatformMatrix | null {
  if (!matrixCache) matrixCache = loadJson<PlatformMatrix>('platform-matrix.json');
  return matrixCache;
}

let featureMapCache: ComponentFeatureMap | null = null;
function getFeatureMap(): ComponentFeatureMap {
  if (!featureMapCache) featureMapCache = loadJson<ComponentFeatureMap>('component-features.json') ?? { components: {}, props: {} };
  return featureMapCache;
}

// ─── TSX parsing helpers ──────────────────────────────────────────────────────

function parseTsx(source: string): ts.SourceFile {
  return ts.createSourceFile('input.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

/** Syntax errors only: no type check or module resolution, so unresolved imports and undeclared names pass. */
function syntaxErrors(source: string): { line: number; column: number; message: string }[] {
  // tsc drops a leading BOM when it reads a file; transpileModule does not, and a shebang after it fails.
  const { diagnostics = [] } = ts.transpileModule(source.replace(/^﻿/, ''), {
    fileName: 'input.tsx',
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest },
  });
  return diagnostics.flatMap((d) => {
    if (!d.file || d.start === undefined) return [];
    const lc = d.file.getLineAndCharacterOfPosition(d.start);
    return [{ line: lc.line + 1, column: lc.character + 1, message: ts.flattenDiagnosticMessageText(d.messageText, '\n') }];
  });
}

// Past the first few, parse errors are mostly the parser's recovery cascading from one mistake.
const MAX_PARSE_ERRORS = 10;

interface JsxUsage {
  tag:    string;
  line:   number;
  attrs:  { name: string; value: string; line: number; expr?: ts.Expression }[];
  /** Raw text of any spread attributes (we can't validate these). */
  spreads: string[];
  node:   ts.JsxOpeningLikeElement;
}

/** Strips the shared "Viro"/"Studio" prefix so name-similarity comparisons aren't dominated by it. */
export function stripComponentPrefix(name: string): string {
  return name.replace(/^(Viro|Studio)/, '');
}

function getJsxTag(node: ts.JsxOpeningLikeElement): string | null {
  const tn = node.tagName;
  if (ts.isIdentifier(tn)) return tn.text;
  return tn.getText();
}

function walkJsx(source: ts.SourceFile, visit: (u: JsxUsage) => void): void {
  const visitNode = (n: ts.Node): void => {
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
      const tag = getJsxTag(n);
      if (tag) {
        const lineCol = source.getLineAndCharacterOfPosition(n.getStart(source));
        const attrs: JsxUsage['attrs'] = [];
        const spreads: string[] = [];
        for (const a of n.attributes.properties) {
          if (ts.isJsxAttribute(a) && a.name && ts.isIdentifier(a.name)) {
            const value = a.initializer ? a.initializer.getText(source) : '';
            const init = a.initializer;
            const expr = init && ts.isJsxExpression(init) ? init.expression : init && ts.isStringLiteral(init) ? init : undefined;
            const line = source.getLineAndCharacterOfPosition(a.getStart(source)).line + 1;
            attrs.push({ name: a.name.text, value, line, ...(expr ? { expr } : {}) });
          } else if (ts.isJsxSpreadAttribute(a)) {
            spreads.push(a.expression.getText(source));
          }
        }
        visit({ tag, line: lineCol.line + 1, attrs, spreads, node: n });
      }
    }
    ts.forEachChild(n, visitNode);
  };
  ts.forEachChild(source, visitNode);
}

const VIRO_PACKAGE = '@reactvision/react-viro';

/**
 * Names the snippet binds itself: local function/class/variable declarations,
 * and imports from anything other than the Viro package.
 *
 * A `Viro`-prefixed tag resolving to one of these is the caller's own wrapper
 * component, so calling it "unknown" would be wrong. A name imported FROM the
 * Viro package is deliberately not collected — that is exactly the case we do
 * want to check against the real component list.
 */
function locallyBoundNames(source: ts.SourceFile): Set<string> {
  const bound = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      if (n.moduleSpecifier.text !== VIRO_PACKAGE) {
        const clause = n.importClause;
        if (clause?.name) bound.add(clause.name.text);
        const named = clause?.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) bound.add(el.name.text);
        } else if (named && ts.isNamespaceImport(named)) {
          bound.add(named.name.text);
        }
      } else if (n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)) {
        // The UI kit's components are viro's, but the index has no props for them: they are not checked as Viro elements.
        const kit = new Set(kitExportNames());
        for (const el of n.importClause.namedBindings.elements) if (kit.has((el.propertyName ?? el.name).text)) bound.add(el.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) &&
      n.name
    ) {
      bound.add(n.name.text);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      bound.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(source, visit);
  return bound;
}

/**
 * Closest known component to `tag`, compared with the shared Viro/Studio
 * prefix stripped — matching on "viro" would otherwise "suggest" whatever
 * happens to be first in map-iteration order, for any tag at all.
 */
export function suggestComponent(
  tag: string,
  known: Iterable<string>,
): string | undefined {
  const target = stripComponentPrefix(tag).toLowerCase();
  if (target.length < 2) return undefined;
  return [...known].find((n) =>
    stripComponentPrefix(n).toLowerCase().includes(target.slice(0, 4)),
  );
}

export interface UnknownComponent {
  tag: string;
  line: number;
  suggestion?: string;
}

/**
 * `Viro*`/`Studio*` JSX tags in `tsx` that this build has no component for:
 * catches an LLM inventing a plausible-sounding component (`ViroCylinder`,
 * which has never existed on any platform).
 */
export function unknownComponentsIn(tsx: string, db: StarterDb): UnknownComponent[] {
  let source: ts.SourceFile;
  try {
    source = parseTsx(tsx);
  } catch {
    return [];
  }
  const components = knownComponentNames(db);
  const bound = locallyBoundNames(source);
  const seen = new Set<string>();
  const unknown: UnknownComponent[] = [];

  walkJsx(source, (u) => {
    if (!u.tag.startsWith('Viro') && !u.tag.startsWith('Studio')) return;
    if (components.has(u.tag) || bound.has(u.tag) || seen.has(u.tag)) return;
    seen.add(u.tag);
    const suggestion = suggestComponent(u.tag, components);
    unknown.push({ tag: u.tag, line: u.line, ...(suggestion ? { suggestion } : {}) });
  });

  return unknown;
}

function walkRequires(source: ts.SourceFile, visit: (path: string, line: number) => void): void {
  const visitNode = (n: ts.Node): void => {
    if (ts.isCallExpression(n)
        && ts.isIdentifier(n.expression)
        && n.expression.text === 'require'
        && n.arguments.length === 1) {
      const arg = n.arguments[0]!;
      if (ts.isStringLiteralLike(arg)) {
        const lc = source.getLineAndCharacterOfPosition(n.getStart(source));
        visit(arg.text, lc.line + 1);
      }
    }
    ts.forEachChild(n, visitNode);
  };
  ts.forEachChild(source, visitNode);
}

// ─── DB lookup of extracted API ───────────────────────────────────────────────

interface ComponentApi {
  name:   string;
  props:  ExtractedProp[];
  events: ExtractedEvent[];
  /** The indexer could not list every prop (an unresolved type in the props). */
  open?:  boolean;
  /** The `<Name>.web` row, for props only the web renderer reads. */
  web?:   { props: ExtractedProp[]; events: ExtractedEvent[] };
}

/**
 * A JSON metadata row written by the indexer, or null. An index built before
 * the row existed has none, and a test stub has no `db` at all, so the checks
 * that need it are skipped.
 */
const STALE_INDEX_NOTE =
  "This server's knowledge index was built before value checks were added: wrong literal values (a string scale, a 2-element position, an unknown physicsBody type) are not reported, and a prop a component takes from ViewProps, ViroCommonProps or ViroObjectProps may be reported as unknown.";

function readIndexMeta<T>(db: StarterDb, key: string): T | null {
  try {
    const row = db.db?.prepare<[string], { value: string }>('SELECT value FROM metadata WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) as T : null;
  } catch {
    return null;
  }
}

/** The keys a ViroMaterials material, a ViroAnimations animation and its `properties` take, from the index; empty when it predates them. */
export function moduleApiKeys(db: StarterDb): { material: string[]; animation: string[]; animated: string[] } {
  const aliases = readIndexMeta<Record<string, TypeAlias>>(db, 'type_aliases') ?? {};
  const membersOf = (name: string) => {
    const a = aliases[name];
    return a?.kind === 'object' ? a.members : {};
  };
  const animation = membersOf('ViroRegisterableAnimation');
  return {
    material: Object.keys(membersOf('ViroMaterial')).length ? [...new Set([...Object.keys(membersOf('ViroMaterial')), ...MATERIAL_KEYS_NOT_TYPED])] : [],
    animation: Object.keys(animation),
    animated: Object.keys((animation['properties'] ? objectTypeMembers(animation['properties']) : null) ?? {}),
  };
}

/**
 * Every component file's name, not only those the indexer found props in: an
 * index built before it learned ViroBase's common props has none for ViroBox,
 * ViroNode or ViroPortal, which declare no props of their own.
 */
function knownComponentNames(db: StarterDb, index = buildComponentIndex(db)): Set<string> {
  const names = new Set(index.keys());
  for (const row of db.listFiles({ pkg: 'components', limit: 100_000, offset: 0 }).rows) {
    names.add((row.path.split('/').pop() ?? row.path).replace(/\.(tsx|ts|jsx|js)$/i, ''));
  }
  return names;
}

export function buildComponentIndex(db: StarterDb): Map<string, ComponentApi> {
  const map = new Map<string, ComponentApi>();
  for (const row of db.listApi({ pkg: 'components' })) {
    const basename = (row.path.split('/').pop() ?? row.path).replace(/\.(tsx|ts|jsx|js)$/i, '');
    map.set(basename, {
      name:   basename,
      props:  row.props_json  ? JSON.parse(row.props_json)  as ExtractedProp[]  : [],
      events: row.events_json ? JSON.parse(row.events_json) as ExtractedEvent[] : [],
    });
  }
  for (const name of readIndexMeta<string[]>(db, 'open_schemas') ?? []) {
    const api = map.get(name);
    if (api) api.open = true;
  }
  for (const [name, api] of map) {
    const native = name.endsWith('.web') ? map.get(name.slice(0, -'.web'.length)) : undefined;
    if (native) native.web = { props: api.props, events: api.events };
  }
  return map;
}

// ─── Value and structure checks ───────────────────────────────────────────────
//
// Only values written as literals in the file are checked (directly, through a
// `const` declared once, or in either branch of a conditional); anything
// computed is skipped, so these checks never guess.

/** The indexer's `type_aliases` metadata row: viro's exported aliases a literal can be checked against. */
type TypeAlias =
  | { kind: 'tuple3' }
  | { kind: 'enum'; values: string[] }
  | { kind: 'object'; members: Record<string, string> };
type ValueShape = TypeAlias | { kind: 'number' } | null;

const MAX_RESOLVE_DEPTH = 4;

function stripCasts(e: ts.Expression): ts.Expression {
  while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e)
      || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

/** Initializers of the file's `const` declarations. A name bound more than once (shadowed, or a parameter too) is left out. */
function constInitializers(source: ts.SourceFile): Map<string, ts.Expression> {
  const consts = new Map<string, ts.Expression>();
  const bindings = new Map<string, number>();
  const visit = (n: ts.Node): void => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)
        || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isImportClause(n)
        || ts.isImportSpecifier(n) || ts.isNamespaceImport(n)) && n.name && ts.isIdentifier(n.name)) {
      bindings.set(n.name.text, (bindings.get(n.name.text) ?? 0) + 1);
      if (ts.isVariableDeclaration(n) && n.initializer && ts.isVariableDeclarationList(n.parent)
          && (n.parent.flags & ts.NodeFlags.Const)) consts.set(n.name.text, n.initializer);
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(source, visit);
  for (const name of [...consts.keys()]) if (bindings.get(name) !== 1) consts.delete(name);
  return consts;
}

function resolveConst(e: ts.Expression, consts: Map<string, ts.Expression>): ts.Expression {
  e = stripCasts(e);
  for (let i = 0; i < MAX_RESOLVE_DEPTH && ts.isIdentifier(e) && consts.has(e.text); i++) e = stripCasts(consts.get(e.text)!);
  return e;
}

/** The values an expression can take: both branches of a conditional, each through in-file consts. */
function valueCandidates(e: ts.Expression, consts: Map<string, ts.Expression>, depth = 0): ts.Expression[] {
  const r = resolveConst(e, consts);
  if (depth < MAX_RESOLVE_DEPTH && ts.isConditionalExpression(r)) {
    return [...valueCandidates(r.whenTrue, consts, depth + 1), ...valueCandidates(r.whenFalse, consts, depth + 1)];
  }
  return [r];
}

function literalNumber(e: ts.Expression): number | null {
  e = stripCasts(e);
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
  return null;
}

function literalNumbers(e: ts.Expression, consts: Map<string, ts.Expression>): number[] | null {
  const r = resolveConst(e, consts);
  if (!ts.isArrayLiteralExpression(r) || r.elements.length === 0) return null;
  const out: number[] = [];
  for (const el of r.elements) {
    const n = ts.isSpreadElement(el) || ts.isOmittedExpression(el) ? null : literalNumber(el);
    if (n === null) return null;
    out.push(n);
  }
  return out;
}

function propertyNamed(obj: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return obj.properties.find(p => p.name !== undefined
    && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
}

function objectTypeMembers(typeText: string): Record<string, string> | null {
  const src = ts.createSourceFile('type.ts', `type X = ${typeText};`, ts.ScriptTarget.Latest, true);
  const decl = src.statements[0];
  if (!decl || !ts.isTypeAliasDeclaration(decl) || !ts.isTypeLiteralNode(decl.type)) return null;
  const members: Record<string, string> = {};
  for (const m of decl.type.members) {
    if (ts.isPropertySignature(m) && m.type && ts.isIdentifier(m.name)) members[m.name.text] = m.type.getText(src).replace(/\s+/g, ' ').trim();
  }
  return members;
}

/** What a stored prop type text can be checked as, or null when it cannot be. */
function shapeOf(typeText: string, aliases: Map<string, TypeAlias>): ValueShape {
  const t = typeText.replace(/^\|\s*/, '').replace(/\s*\|\s*undefined$/, '').trim();
  if (t === 'number') return { kind: 'number' };
  if (/^\[\s*number\s*,\s*number\s*,\s*number\s*\]$/.test(t)) return { kind: 'tuple3' };
  const parts = t.split('|').map(s => s.trim());
  if (parts.every(s => /^(["'])[^"']*\1$/.test(s))) return { kind: 'enum', values: parts.map(s => s.slice(1, -1)) };
  const alias = aliases.get(t);
  if (alias) return alias;
  if (t.startsWith('{')) {
    const members = objectTypeMembers(t);
    if (members) return { kind: 'object', members };
  }
  return null;
}

/** Why a statically known value does not fit `shape`, or null when it fits or is not known. */
function valueProblem(e: ts.Expression, shape: ValueShape, aliases: Map<string, TypeAlias>, consts: Map<string, ts.Expression>, depth = 0): string | null {
  if (!shape || depth > MAX_RESOLVE_DEPTH) return null;
  e = stripCasts(e);
  if (ts.isConditionalExpression(e)) {
    return valueProblem(e.whenTrue, shape, aliases, consts, depth + 1) ?? valueProblem(e.whenFalse, shape, aliases, consts, depth + 1);
  }
  if (ts.isIdentifier(e) && consts.has(e.text)) return valueProblem(consts.get(e.text)!, shape, aliases, consts, depth + 1);
  if (ts.isElementAccessExpression(e)) {
    // PINS[i]: only when every element of an in-file const array is wrong, since i is not known.
    const base = stripCasts(e.expression);
    const arr = ts.isIdentifier(base) && consts.has(base.text) ? stripCasts(consts.get(base.text)!) : null;
    if (arr && ts.isArrayLiteralExpression(arr) && arr.elements.length > 0) {
      const problems = arr.elements.map(el => valueProblem(el, shape, aliases, consts, depth + 1));
      if (problems.every(p => p)) return `every element of ${(base as ts.Identifier).text} is wrong: ${problems[0]}`;
    }
    return null;
  }
  switch (shape.kind) {
    case 'tuple3':
      if (ts.isStringLiteralLike(e)) return 'a string; expected [x, y, z] numbers';
      if (ts.isNumericLiteral(e)) return 'a single number; expected [x, y, z]';
      if (ts.isObjectLiteralExpression(e)) return 'an object; expected [x, y, z]';
      if (ts.isArrayLiteralExpression(e)) {
        if (e.elements.some(x => ts.isSpreadElement(x))) return null;
        if (e.elements.some(x => ts.isArrayLiteralExpression(stripCasts(x)))) return 'a nested array; expected [x, y, z] numbers';
        if (e.elements.some(x => ts.isStringLiteralLike(stripCasts(x)))) return 'an array containing a string; expected [x, y, z] numbers';
        if (e.elements.length !== 3) return `${e.elements.length} elements; expected 3 ([x, y, z])`;
      }
      return null;
    case 'number':
      if (ts.isStringLiteralLike(e)) return `a string ("${e.text}"); expected a number`;
      if (ts.isArrayLiteralExpression(e)) return 'an array; expected a number';
      return null;
    case 'enum':
      if (ts.isStringLiteralLike(e) && !shape.values.includes(e.text)) {
        return `"${e.text}", which is not one of ${shape.values.map(v => `"${v}"`).join(', ')}`;
      }
      return null;
    case 'object':
      if (!ts.isObjectLiteralExpression(e)) return null;
      for (const p of e.properties) {
        if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) continue;
        // Keys the type does not list are not reported: many are valid but untyped.
        const memberType = shape.members[p.name.text];
        if (memberType === undefined) continue;
        const problem = valueProblem(p.initializer, shapeOf(memberType, aliases), aliases, consts, depth + 1);
        if (problem) return `${p.name.text}: ${problem}`;
      }
      return null;
  }
}

// virocore VROText.h: kTextPointToWorldScale, 1 cm per font point before the node's scale.
const TEXT_METRES_PER_POINT = 0.01;
const VIRO_TEXT_DEFAULT_FONT_SIZE = 18;
// Below this a glyph has too few pixels to stay sharp at a label's size.
const TEXT_SHARP_FONT_SIZE = 30;
// A portrait phone's 852 px span about 67 degrees in AR; a 3D scene's default camera spans 90 degrees
// (virocore kFovMonoMajor). Text faces the camera in the middle of the view, where a metre seen from 1 m
// covers the fewest pixels: 426 / tan(half the view), about 644 px in AR and 426 px in 3D. Capitals are
// about 0.7 of the font size, and 10 px is the smallest a caption reads at. Text is judged at 2 m, the
// near edge of where a scene usually puts content.
const pxPerMetreAt1m = (longAxisFovDeg: number) => 426 / Math.tan(longAxisFovDeg * Math.PI / 360);
const THREE_D_ROOTS = new Set(['ViroScene', 'ViroVRSceneNavigator', 'Viro3DSceneNavigator']);
const AR_ROOTS = new Set(['ViroARScene', 'ViroARSceneNavigator']);
const CAP_HEIGHT = 0.7;
const READABLE_CAP_PX = 10;
const TEXT_CHECK_DISTANCE_M = 2;
// Text on an image marker, where the file cannot say how far it is: a print is looked at from about a metre.
const TEXT_ON_PRINT_DISTANCE_M = 1;
// fontSize x scale per metre of distance for 10 px capitals, rounded up to one decimal.
const perMetreRule = (px: number) => Math.ceil(READABLE_CAP_PX / (CAP_HEIGHT * TEXT_METRES_PER_POINT * px) * 10) / 10;
export const TEXT_RULE_AR = perMetreRule(pxPerMetreAt1m(67));
export const TEXT_RULE_3D = perMetreRule(pxPerMetreAt1m(90));

const SCENE_ROOTS = new Set(['ViroARScene', 'ViroScene']);

function literalAttr(el: ts.JsxOpeningLikeElement, name: string, consts: Map<string, ts.Expression>): { present: boolean; value: number[] | null } {
  const attr = el.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === name);
  if (!attr || !ts.isJsxAttribute(attr)) return { present: false, value: null };
  const init = attr.initializer;
  const expr = init && ts.isJsxExpression(init) ? init.expression : undefined;
  return { present: true, value: expr ? numbersIn(expr, consts) : null };
}

function literalAttrNumber(el: ts.JsxOpeningLikeElement, name: string, consts: Map<string, ts.Expression>): number | null {
  const attr = el.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === name);
  const init = attr && ts.isJsxAttribute(attr) ? attr.initializer : undefined;
  const expr = init && ts.isJsxExpression(init) ? init.expression : undefined;
  return expr ? literalNumber(resolveConst(expr, consts)) : null;
}

/** literalNumbers, with each element also read through `consts`: `[s, s, s]` where s is a const or a bound prop. */
function numbersIn(e: ts.Expression, consts: Map<string, ts.Expression>): number[] | null {
  const r = resolveConst(e, consts);
  if (!ts.isArrayLiteralExpression(r) || r.elements.length === 0) return null;
  const out: number[] = [];
  for (const el of r.elements) {
    const n = ts.isSpreadElement(el) || ts.isOmittedExpression(el) ? null : literalNumber(resolveConst(el, consts));
    if (n === null) return null;
    out.push(n);
  }
  return out;
}

/**
 * Where a text is drawn: the product of the literal y scales of the JSX elements around it (unknown ones count
 * as 1), and its position from the camera's start when every position up to the scene root is a literal and
 * nothing on the way is anchored to something the camera finds (a plane, an image). Rotations are ignored, so
 * the distance is approximate. Inside an in-file component the walk goes on at each place it is used, with the
 * props written there (or the defaults) standing in for its parameters, so one text can be placed several ways.
 */
interface TextFrame { pos: number[] | null; scale: number; known: boolean; env: Map<string, ts.Expression>; usedAt?: number; root?: string; onPrint?: boolean }

// viro components/UI/ViroUIConstants.ts READ_AT: the distance a ViroUICard is drawn to be read from.
const KIT_READ_AT = 2.2;
const MAX_COMPONENT_DEPTH = 3;
const MAX_COMPONENT_USES = 8;
const MAX_TEXT_FRAMES = 32;
const componentUses = new WeakMap<ts.SourceFile, Map<string, ts.JsxOpeningLikeElement[]>>();

/** The first MAX_COMPONENT_USES elements of the file named `name`, found once per file. */
function usesOf(source: ts.SourceFile, name: string): ts.JsxOpeningLikeElement[] {
  let byName = componentUses.get(source);
  if (!byName) componentUses.set(source, (byName = new Map()));
  let uses = byName.get(name);
  if (!uses) {
    const found: ts.JsxOpeningLikeElement[] = [];
    const visit = (n: ts.Node): void => {
      if (found.length >= MAX_COMPONENT_USES) return;
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && getJsxTag(n) === name) found.push(n);
      ts.forEachChild(n, visit);
    };
    visit(source);
    byName.set(name, (uses = found));
  }
  return uses;
}

/** The nearest JSX element around `el`, or the in-file component `el` is the top of. */
function jsxParent(el: ts.JsxOpeningLikeElement): { parent: ts.JsxOpeningLikeElement } | { component: { name: string; fn: ts.SignatureDeclaration } } | null {
  const self = ts.isJsxOpeningElement(el) ? el.parent : el;
  for (let p: ts.Node | undefined = self.parent; p; p = p.parent) {
    if (ts.isJsxElement(p)) return { parent: p.openingElement };
    if (ts.isFunctionDeclaration(p) || ts.isArrowFunction(p) || ts.isFunctionExpression(p)) {
      const name = ts.isFunctionDeclaration(p) ? p.name?.text
        : ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name) ? p.parent.name.text : undefined;
      // A callback (items.map(...)) has no name of its own and stays inside the JSX around it.
      if (name && /^[A-Z]/.test(name)) return { component: { name, fn: p } };
    }
  }
  return null;
}

/** `env` plus a component's destructured props, bound to what `use` writes for them or to their defaults. */
function bindProps(fn: ts.SignatureDeclaration, use: ts.JsxOpeningLikeElement, env: Map<string, ts.Expression>): Map<string, ts.Expression> {
  const bound = new Map(env);
  const first = fn.parameters[0];
  if (!first || !ts.isObjectBindingPattern(first.name)) return bound;
  for (const b of first.name.elements) {
    if (!ts.isIdentifier(b.name)) continue;
    const key = b.propertyName && ts.isIdentifier(b.propertyName) ? b.propertyName.text : b.name.text;
    const attr = use.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === key);
    const init = attr && ts.isJsxAttribute(attr) ? attr.initializer : undefined;
    const value = init ? (ts.isJsxExpression(init) ? init.expression : init) : b.initializer;
    if (value) bound.set(b.name.text, value);
    else bound.delete(b.name.text);
  }
  return bound;
}

/** The frames `el`'s own position and scale are applied in: one per way the file places it. */
function textFrames(el: ts.JsxOpeningLikeElement, env: Map<string, ts.Expression>, source: ts.SourceFile, depth = 0): TextFrame[] {
  const own = getJsxTag(el) ?? '';
  if (SCENE_ROOTS.has(own)) return [{ pos: [0, 0, 0], scale: 1, known: false, env, root: own }];
  const up = jsxParent(el);
  if (up && 'parent' in up) {
    const parent = up.parent;
    const tag = getJsxTag(parent) ?? '';
    return textFrames(parent, env, source, depth).map((f) => {
      if (SCENE_ROOTS.has(tag)) return f;
      const p = literalAttr(parent, 'position', f.env);
      let s = literalAttr(parent, 'scale', f.env);
      // A component (the kit's ViroUICard) may take one number for all three axes; a Viro node may not.
      if (s.present && !s.value && (!tag.startsWith('Viro') || tag.startsWith('ViroUI'))) {
        const n = literalAttrNumber(parent, 'scale', f.env);
        if (n !== null) s = { present: true, value: [n] };
      }
      let sv = s.value ? Math.abs(s.value[1] ?? s.value[0]!) : null;
      let unreadable = s.present && !s.value;
      // The kit's ViroUICard scales itself by readFrom / KIT_READ_AT, on top of its scale.
      if (tag === 'ViroUICard' && literalAttr(parent, 'readFrom', f.env).present) {
        const r = literalAttrNumber(parent, 'readFrom', f.env);
        if (r === null) unreadable = true;
        else sv = (sv ?? 1) * Math.abs(r) / KIT_READ_AT;
      }
      const pos = f.pos && !tag.startsWith('ViroAR') && !(p.present && !p.value) && !unreadable
        ? f.pos.map((v, i) => v + (p.value?.[i] ?? 0) * f.scale)
        : null;
      return { ...f, pos, scale: f.scale * (sv ?? 1), known: f.known || sv !== null, onPrint: f.onPrint || tag === 'ViroARImageMarker' };
    });
  }
  if (up && depth < MAX_COMPONENT_DEPTH) {
    const uses = usesOf(source, up.component.name);
    if (uses.length) {
      return uses.flatMap((use) => textFrames(use, env, source, depth + 1).map((f) => ({
        ...f,
        env: bindProps(up.component.fn, use, f.env),
        usedAt: f.usedAt ?? source.getLineAndCharacterOfPosition(use.getStart(source)).line + 1,
      }))).slice(0, MAX_TEXT_FRAMES);
    }
  }
  return [{ pos: null, scale: 1, known: false, env }];
}

/** The keys a JSX element gets from `{...helper(args)}` spreads of in-file arrow helpers or object literals, each with the scope to read it in; null when one is not readable. */
function spreadProps(el: ts.JsxOpeningLikeElement, env: Map<string, ts.Expression>): Map<string, { expr: ts.Expression; scope: Map<string, ts.Expression> }> | null {
  const out = new Map<string, { expr: ts.Expression; scope: Map<string, ts.Expression> }>();
  for (const a of el.attributes.properties) {
    if (!ts.isJsxSpreadAttribute(a)) continue;
    let r = resolveConst(a.expression, env);
    let scope = env;
    if (ts.isCallExpression(r) && ts.isIdentifier(r.expression) && env.has(r.expression.text)) {
      const call = r;
      const fn = stripCasts(env.get(r.expression.text)!);
      if (!ts.isArrowFunction(fn) || !ts.isExpression(fn.body)) return null;
      scope = new Map(env);
      fn.parameters.forEach((param, i) => {
        if (!ts.isIdentifier(param.name)) return;
        const arg = call.arguments[i] ?? param.initializer;
        if (arg) scope.set(param.name.text, arg);
        else scope.delete(param.name.text);
      });
      r = stripCasts(fn.body);
    }
    const props = ts.isObjectLiteralExpression(r) ? materialProps(r, scope) : null;
    if (!props) return null;
    for (const [k, v] of props) out.set(k, { expr: v, scope });
  }
  return out;
}

/** The literal style.fontSize of a ViroText, its default when unset, or null when not known. */
function textFontSize(style: { expr?: ts.Expression } | undefined, consts: Map<string, ts.Expression>): number | null {
  if (!style) return VIRO_TEXT_DEFAULT_FONT_SIZE;
  if (!style.expr) return null;
  const obj = resolveConst(style.expr, consts);
  if (!ts.isObjectLiteralExpression(obj)) return null;
  const fontSize = propertyNamed(obj, 'fontSize');
  if (!fontSize) return obj.properties.some(p => ts.isSpreadAssignment(p)) ? null : VIRO_TEXT_DEFAULT_FONT_SIZE;
  if (ts.isShorthandPropertyAssignment(fontSize)) return literalNumber(resolveConst(fontSize.name, consts));
  return ts.isPropertyAssignment(fontSize) ? literalNumber(resolveConst(fontSize.initializer, consts)) : null;
}

/** Whether the style literal names a fontSize: the default size is the library's choice, not the scene's. */
function writesFontSize(style: { expr?: ts.Expression } | undefined, consts: Map<string, ts.Expression>): boolean {
  const obj = style?.expr ? resolveConst(style.expr, consts) : null;
  return !!obj && ts.isObjectLiteralExpression(obj) && !!propertyNamed(obj, 'fontSize');
}

/** A component in another file that draws one ViroText: its scale, and where its fontSize and position come from. */
interface KitText {
  from: string;
  scale: number;
  fontSize: number | null;
  position: (number | { prop: string; fallback: number | null; plus?: number })[];
}

/**
 * The exported components of `kitSource` whose own JSX is a ViroText with a literal scale, and those that draw
 * one of these with a fixed fontSize (the kit's Button and Dropdown labels), placed at their own x and y.
 */
function kitTextComponents(kitSource: string, from: string): Map<string, KitText> {
  const out = new Map<string, KitText>();
  const source = parseTsx(kitSource);
  const consts = constInitializers(source);
  for (const st of source.statements) {
    if (!ts.isFunctionDeclaration(st) || !st.name || !st.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const param = st.parameters[0];
    const defaults = new Map<string, ts.Expression | undefined>();
    if (param && ts.isObjectBindingPattern(param.name)) {
      for (const b of param.name.elements) if (ts.isIdentifier(b.name)) defaults.set(b.name.text, b.initializer);
    }
    let text: ts.JsxOpeningLikeElement | null = null;
    const visit = (n: ts.Node): void => {
      if (text) return;
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && getJsxTag(n) === 'ViroText') text = n;
      else ts.forEachChild(n, visit);
    };
    visit(st);
    // Assigned in the callback, which narrowing does not see.
    const el = text as ts.JsxOpeningLikeElement | null;
    if (!el) continue;
    const scale = literalAttr(el, 'scale', consts).value;
    if (!scale) continue;
    // A parameter stands for the prop of that name at each use, or its default.
    const fromParam = (e: ts.Expression): number | { prop: string; fallback: number | null } | null => {
      const r = stripCasts(e);
      if (ts.isIdentifier(r) && defaults.has(r.text)) {
        const d = defaults.get(r.text);
        return { prop: r.text, fallback: d ? literalNumber(resolveConst(d, consts)) : null };
      }
      return literalNumber(resolveConst(r, consts));
    };
    const styleAttr = el.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === 'style');
    const styleInit = styleAttr && ts.isJsxAttribute(styleAttr) && styleAttr.initializer && ts.isJsxExpression(styleAttr.initializer) ? styleAttr.initializer.expression : undefined;
    const style = styleInit ? resolveConst(styleInit, consts) : null;
    const fs = style && ts.isObjectLiteralExpression(style) ? propertyNamed(style, 'fontSize') : undefined;
    const fsExpr = fs && ts.isShorthandPropertyAssignment(fs) ? fs.name : fs && ts.isPropertyAssignment(fs) ? fs.initializer : undefined;
    const fsValue = fsExpr ? fromParam(fsExpr) : VIRO_TEXT_DEFAULT_FONT_SIZE;
    if (fsValue === null || (typeof fsValue !== 'number' && fsValue.prop !== 'fontSize')) continue;
    const posAttr = el.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === 'position');
    const posInit = posAttr && ts.isJsxAttribute(posAttr) && posAttr.initializer && ts.isJsxExpression(posAttr.initializer) ? posAttr.initializer.expression : undefined;
    const posArr = posInit ? resolveConst(posInit, consts) : null;
    const position = posArr && ts.isArrayLiteralExpression(posArr) && posArr.elements.length === 3
      ? posArr.elements.map(e => ts.isExpression(e) ? fromParam(e) : null)
      : posInit ? null : [0, 0, 0];
    if (!position || position.some(c => c === null)) continue;
    out.set(st.name.text, {
      from,
      scale: Math.abs(scale[1] ?? scale[0]!),
      fontSize: typeof fsValue === 'number' ? fsValue : fsValue.fallback,
      position: position as KitText['position'],
    });
  }
  // The offsets between a component's x, y and the text it draws (a few millimetres in z) are left out.
  for (const st of source.statements) {
    if (!ts.isFunctionDeclaration(st) || !st.name || out.has(st.name.text) || !st.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const param = st.parameters[0];
    const defaults = new Map<string, ts.Expression | undefined>();
    if (param && ts.isObjectBindingPattern(param.name)) {
      for (const b of param.name.elements) if (ts.isIdentifier(b.name)) defaults.set(b.name.text, b.initializer);
    }
    if (!defaults.has('x') || !defaults.has('y')) continue;
    let inner: { el: ts.JsxOpeningLikeElement; kit: KitText } | null = null;
    const visit = (n: ts.Node): void => {
      if (inner) return;
      const kit = (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) ? out.get(getJsxTag(n) ?? '') : undefined;
      if (kit && kit.from === from) inner = { el: n as ts.JsxOpeningLikeElement, kit };
      else ts.forEachChild(n, visit);
    };
    visit(st);
    const found = inner as { el: ts.JsxOpeningLikeElement; kit: KitText } | null;
    if (!found) continue;
    const written = (name: string) => found.el.attributes.properties.some(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === name);
    const fontSize = written('fontSize') ? literalAttrNumber(found.el, 'fontSize', consts) : found.kit.fontSize;
    if (fontSize === null) continue;
    const offset = (name: string) => (written(name) ? literalAttrNumber(found.el, name, consts) : 0);
    const dx = offset('x');
    const dy = offset('y');
    if (dx === null || dy === null) continue;
    const at = (name: 'x' | 'y', plus: number) => {
      const d = defaults.get(name);
      return { prop: name, fallback: d ? literalNumber(resolveConst(d, consts)) : 0, plus };
    };
    out.set(st.name.text, { from, scale: found.kit.scale, fontSize, position: [at('x', dx), at('y', dy), 0] });
  }
  return out;
}

/** viro's UI kit (its components/UI folder) as copied into vendor/examples/kit, by path: from dist/src/tools or from src/tools under tsx. */
let shippedKit: Map<string, string> | null | undefined;
function shippedKitFiles(): Map<string, string> | null {
  if (shippedKit !== undefined) return shippedKit;
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = [join(here, '..', '..', '..', 'vendor', 'examples', 'kit'), join(here, '..', '..', 'vendor', 'examples', 'kit')].find(d => existsSync(join(d, 'index.ts')));
  if (!dir) return (shippedKit = null);
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f)).sort();
  return (shippedKit = new Map(files.map(f => [f.split(sep).join('/'), readFileSync(join(dir, f), 'utf8')])));
}

/** The names the kit adds to @reactvision/react-viro (its index's exports), which an index built before the kit was in viro lacks. */
let kitExports: string[] | undefined;
function kitExportNames(): string[] {
  if (kitExports) return kitExports;
  const index = shippedKitFiles()?.get('index.ts');
  const names: string[] = [];
  for (const st of index ? parseTsx(index).statements : []) {
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) names.push(...st.exportClause.elements.map(e => e.name.text));
  }
  return (kitExports = names);
}
let viroKit: Map<string, KitText> | null | undefined;
function viroKitTexts(): Map<string, KitText> | null {
  if (viroKit !== undefined) return viroKit;
  const files = shippedKitFiles();
  // Read as one file with no imports, so a size declared in one file and used in another resolves.
  const kit = files && [...files.values()].map(f => f.replace(/^import .*;$/gm, '')).join('\n');
  return (viroKit = kit ? kitTextComponents(kit, 'components/UI') : null);
}
const withKitExports = (exported: string[] | null): string[] | null => (exported ? [...exported, ...kitExportNames()] : null);

const IMPORT_EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.jsx', '/index.js'];

/**
 * Text components the file imports, by the name it uses for them: viro's UI kit from @reactvision/react-viro, and
 * components from a file of its own, read from `files`.
 */
function importedTextComponents(source: ts.SourceFile, ctx: LintContext | undefined): Map<string, KitText> {
  const out = new Map<string, KitText>();
  for (const st of source.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.importClause?.isTypeOnly) continue;
    const spec = st.moduleSpecifier.text;
    if (!spec.startsWith('.') && spec !== VIRO_PACKAGE) continue;
    const named = st.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    let components: Map<string, KitText> | null = null;
    if (spec === VIRO_PACKAGE) {
      components = viroKitTexts();
    } else if (ctx?.files) {
      const base = posix.normalize(posix.join(posix.dirname(ctx.path ?? 'scene.tsx'), spec));
      const hit = IMPORT_EXTENSIONS.map(e => base + e).find(k => ctx.files![k] !== undefined);
      if (hit) components = kitTextComponents(ctx.files[hit]!, hit);
    }
    if (!components) continue;
    for (const el of named.elements) {
      if (el.isTypeOnly) continue;
      const kit = components.get((el.propertyName ?? el.name).text);
      if (kit) out.set(el.name.text, kit);
    }
  }
  return out;
}

export interface LintContext {
  /** The checked file's path in the project, for resolving its relative imports. */
  path?: string;
  /** The project's source files by root-relative path. */
  files?: Record<string, string>;
}

type StructureKind = 'unwired_plane_selector' | 'text_too_small' | 'text_low_resolution' | 'text_clipped' | 'scaled_physics_collider' | 'thin_physics_box' | 'constant_physics_velocity' | 'materials_untextured' | 'unknown_material_name';
interface StructureIssue { kind: StructureKind; component: string; prop?: string; line: number; message: string; suggestion?: string }

const PLANE_SELECTOR_TRAP = 'ar-plane-selector-needs-anchor-event-wiring';

/** Warnings about scenes that validate but do not behave: an unwired plane selector, unreadable text, broken physics. */
function structureWarnings(source: ts.SourceFile, tsx: string, consts: Map<string, ts.Expression>, kitTexts: Map<string, KitText>): StructureIssue[] {
  const issues: StructureIssue[] = [];
  // Set inside the walk callback, so declared without narrowing to null.
  let selectorLine = null as number | null;
  let selectorWithoutRefLine = null as number | null;
  const fmt = (n: number): string => String(Number(n.toPrecision(3)));
  // A minimum, so rounded up: the scale it prints must pass.
  const fmtUp = (n: number): string => { const step = 10 ** (Math.floor(Math.log10(n)) - 2); return String(Number((Math.ceil(n / step - 1e-9) * step).toPrecision(3))); };
  // A text with no scene root above it in this file is in a 3D scene only when the file shows nothing of AR.
  const tags = new Set<string>();
  walkJsx(source, (u) => { tags.add(u.tag); });
  const fileIs3D = [...THREE_D_ROOTS].some(t => tags.has(t)) && ![...AR_ROOTS].some(t => tags.has(t));

  // Text of this size and total scale, drawn at `pos` (null when the file does not say), as an issue when it
  // is too small to read there.
  const tooSmallText = (f: TextFrame, size: number, sy: number, pos: number[] | null, label: string, component: string, line: number): StructureIssue | null => {
    const in3D = f.root ? THREE_D_ROOTS.has(f.root) : fileIs3D;
    const perMetre = in3D ? TEXT_RULE_3D : TEXT_RULE_AR;
    const readableWithin = size * sy / perMetre;
    const distance = pos ? Math.hypot(pos[0]!, pos[1]!, pos[2]!) : null;
    // Judged where the file puts the text, or at 2 m (1 m on a print) when the file does not say.
    const at = distance !== null && distance > 0.1 ? distance : f.onPrint ? TEXT_ON_PRINT_DISTANCE_M : TEXT_CHECK_DISTANCE_M;
    if (readableWithin >= at) return null;
    const capsCm = CAP_HEIGHT * size * TEXT_METRES_PER_POINT * sy;
    const scaleText = f.known ? `scale ${fmt(sy)} (its own times its parent nodes')` : `scale ${fmt(sy)}`;
    const where = distance !== null && distance > 0.1 ? `This text is about ${fmt(at)} m from the camera's start.`
      : f.onPrint ? 'A print is looked at from about 1 m.' : 'Content sits 2 to 3 m away.';
    const use = f.usedAt ? ` As placed by line ${f.usedAt}.` : '';
    const view = in3D ? "on a phone (10 px) in a 3D scene's wider view" : 'on a phone (10 px)';
    return {
      kind: 'text_too_small', component, prop: 'scale', line,
      message: `${label} fontSize ${fmt(size)} at ${scaleText} draws capitals about ${fmt(capsCm * 100)} cm tall, readable ${view} only within ${fmt(readableWithin)} m. ${where}${use}`,
      suggestion: `${in3D ? 'In a 3D scene make' : 'Make'} fontSize x scale, parent scales included, at least ${perMetre} times the viewing distance in metres: ${fmt(perMetre * 2)} at 2 m, ${fmt(perMetre * 3)} at 3 m (fontSize ${fmt(size)} needs scale ${fmtUp(perMetre * at / size)} or more at ${fmt(at)} m). Raise the scale rather than lowering fontSize, which blurs the glyphs.`,
    };
  };

  walkJsx(source, (u) => {
    const attr = (name: string) => u.attrs.find(a => a.name === name);

    // A spread may carry the ref, and a ref that is not created in this file may be wired where it is.
    if (u.tag === 'ViroARPlaneSelector' && u.spreads.length === 0) {
      const ref = attr('ref');
      const refExpr = ref?.expr ? stripCasts(ref.expr) : null;
      if (!ref) selectorWithoutRefLine ??= u.line;
      else if (refExpr && ts.isIdentifier(refExpr)
          && new RegExp(`\\b${refExpr.text.replace(/\$/g, '\\$')}\\s*=\\s*(?:React\\.)?(?:useRef|createRef)\\b`).test(tsx)) selectorLine ??= u.line;
    }

    const scaleAttr = attr('scale');
    const scale = scaleAttr?.expr ? literalNumbers(scaleAttr.expr, consts) : null;

    const kit = kitTexts.get(u.tag);
    if (kit) {
      // A text component from another file (the kit's Text): its own ViroText's scale and position, with the
      // fontSize, x and y written here or the component's defaults.
      const prop = (name: string, env: Map<string, ts.Expression>, fallback: number | null) => attr(name) ? literalAttrNumber(u.node, name, env) : fallback;
      for (const f of textFrames(u.node, consts, source)) {
        const size = prop('fontSize', f.env, kit.fontSize);
        if (size === null) continue;
        const local = kit.position.map((c) => {
          if (typeof c === 'number') return c;
          const v = prop(c.prop, f.env, c.fallback);
          return v === null ? null : v + (c.plus ?? 0);
        });
        const pos = f.pos && local.every((v) => v !== null) ? f.pos.map((v, i) => v + local[i]! * f.scale) : null;
        const issue = tooSmallText({ ...f, known: true }, size, kit.scale * f.scale, pos, `<${u.tag}> (${kit.from}'s ViroText)`, u.tag, u.line);
        if (issue) { issues.push(issue); break; }
      }
    }

    if (u.tag === 'ViroText') {
      const styleAttr = attr('style');
      const fontSize = textFontSize(styleAttr, consts);
      let tooSmall: StructureIssue | null = null;
      for (const f of textFrames(u.node, consts, source)) {
        // A scale the file does not spell out is not known; enclosing ones it cannot read count as 1.
        const spread = u.spreads.length ? spreadProps(u.node, f.env) : new Map<string, { expr: ts.Expression; scope: Map<string, ts.Expression> }>();
        const fromSpread = scaleAttr ? undefined : spread?.get('scale');
        const ownValues = scaleAttr?.expr ? numbersIn(scaleAttr.expr, f.env) : fromSpread ? numbersIn(fromSpread.expr, fromSpread.scope) : null;
        const own = scaleAttr || fromSpread ? (ownValues ? Math.abs(ownValues[1] ?? ownValues[0]!) : null) : spread ? 1 : null;
        const size = textFontSize(styleAttr, f.env);
        if (size === null || own === null || !(scaleAttr || fromSpread || f.known)) continue;
        const p = literalAttr(u.node, 'position', f.env);
        const pos = f.pos && !(p.present && !p.value) ? f.pos.map((v, i) => v + (p.value?.[i] ?? 0) * f.scale) : null;
        tooSmall = tooSmallText(f, size, own * f.scale, pos, '<ViroText>', u.tag, scaleAttr?.line ?? u.line);
        if (tooSmall) break;
      }
      if (tooSmall) {
        issues.push(tooSmall);
      } else if (fontSize !== null && fontSize < TEXT_SHARP_FONT_SIZE && writesFontSize(styleAttr, consts)) {
        issues.push({
          kind: 'text_low_resolution', component: u.tag, prop: 'style', line: styleAttr!.line,
          message: `<ViroText> fontSize ${fmt(fontSize)} draws each glyph ${fmt(fontSize)} pixels tall, which looks blurry at reading size.`,
          suggestion: 'Use fontSize 40 to 60 and scale the node down to the size you want, e.g. scale 0.15, with width and height given before scale.',
        });
      }
      const heightAttr = attr('height');
      const height = heightAttr?.expr ? literalNumber(resolveConst(heightAttr.expr, consts)) : null;
      const clipMode = attr('textClipMode');
      const unclipped = !!clipMode?.expr && ts.isStringLiteralLike(stripCasts(clipMode.expr)) && (stripCasts(clipMode.expr) as ts.StringLiteralLike).text === 'None';
      if (fontSize !== null && heightAttr && height !== null && !unclipped && height < fontSize * TEXT_METRES_PER_POINT) {
        issues.push({
          kind: 'text_clipped', component: u.tag, prop: 'height', line: heightAttr.line,
          message: `<ViroText> height ${fmt(height)} is less than one line at fontSize ${fmt(fontSize)} (${fmt(fontSize * TEXT_METRES_PER_POINT)} before scale), so the text is clipped away.`,
          suggestion: `Give height at least ${fmt(fontSize * TEXT_METRES_PER_POINT * 1.3)} per line: width and height are in the text's own units, before scale.`,
        });
      }
    }

    const bodyAttr = attr('physicsBody');
    const body = bodyAttr?.expr ? resolveConst(bodyAttr.expr, consts) : null;
    if (!bodyAttr || !body || !ts.isObjectLiteralExpression(body) || body.properties.some(p => ts.isSpreadAssignment(p))) return;
    const typeProp = propertyNamed(body, 'type');
    const types = new Set(typeProp && ts.isPropertyAssignment(typeProp)
      ? valueCandidates(typeProp.initializer, consts).flatMap(c => ts.isStringLiteralLike(c) ? [c.text] : [])
      : []);

    // Box sizes only: another geometry's collider (a sphere's, a model's) is not built this way.
    const dims = u.tag === 'ViroBox' && !propertyNamed(body, 'shape')
      ? (['width', 'height', 'length'] as const).map((dim, axis) => {
          const a = attr(dim);
          const v = a ? (a.expr ? literalNumber(resolveConst(a.expr, consts)) : null) : 1;
          return { dim, line: a?.line ?? u.line, size: v === null ? null : Math.abs(v), scale: scaleAttr ? (scale ? Math.abs(scale[axis] ?? 1) : null) : 1 };
        })
      : null;

    let scaledFired = false;
    if (dims && scaleAttr && scale && dims.every(d => d.size !== null)) {
      // virocore up to 3.3.0 builds the box from its unscaled half extents, keeps the margin Bullet gave
      // that size (0.04 m, or 10% of the smallest half extent) and then scales it: core = half x scale - margin.
      const margin = Math.min(0.04, 0.1 * Math.min(...dims.map(d => d.size! / 2)));
      const worst = dims
        .map(d => ({ ...d, core: (d.size! / 2) * d.scale! - margin }))
        .reduce((a, b) => (b.core < a.core ? b : a));
      if (worst.core < 0.0099) {
        scaledFired = true;
        issues.push({
          kind: 'scaled_physics_collider', component: u.tag, prop: 'scale', line: scaleAttr.line,
          message: `<ViroBox> has a physicsBody with no shape and is sized by scale (${worst.dim} ${fmt(worst.size!)} x ${fmt(worst.scale!)}). In Viro 3.3.0 and earlier its collider keeps the unscaled box's ${fmt(margin)} m margin, so its core on that axis is ${fmt(worst.core)} m and a sphere slides off it.`,
          suggestion: 'Set the size with width, height and length instead of scale (at least 0.02 m each, 0.05 m is safer for a surface a ball rests on).',
        });
      }
    }

    if (dims && !scaledFired && (types.has('Static') || types.has('Kinematic'))) {
      for (const d of dims) {
        if (d.size === null || d.scale === null) continue;
        const drawn = d.size * d.scale;
        if (drawn < 0.02) {
          issues.push({
            kind: 'thin_physics_box', component: u.tag, prop: d.dim, line: d.line,
            message: `<ViroBox> is a ${types.has('Static') ? 'Static' : 'Kinematic'} body ${fmt(drawn)} m thick on its ${d.dim}. A sphere slides off a box about 1 cm thick.`,
            suggestion: 'Give it a width, height and length of at least 0.02 m (0.05 m is safer), and keep its top at the surface height.',
          });
          break;
        }
      }
    }

    const velocity = propertyNamed(body, 'velocity');
    if (types.has('Dynamic') && velocity && ts.isPropertyAssignment(velocity)) {
      const moving = valueCandidates(velocity.initializer, consts).some(c => literalNumbers(c, consts)?.some(n => n !== 0));
      if (moving) {
        issues.push({
          kind: 'constant_physics_velocity', component: u.tag, prop: 'physicsBody', line: bodyAttr.line,
          message: `<${u.tag}> sets a non-zero physicsBody.velocity on a Dynamic body. The velocity is reasserted every physics step, so gravity and collisions cannot change it.`,
          suggestion: 'To launch the body, call setVelocity or applyImpulse on the node\'s ref from a handler instead.',
        });
      }
    }
  });

  if (selectorWithoutRefLine !== null || (selectorLine !== null && !/\bhandleAnchorFound\b/.test(tsx))) {
    const trap = loadTraps().find(t => t.id === PLANE_SELECTOR_TRAP);
    const what = selectorWithoutRefLine !== null
      ? 'has no ref'
      : 'never receives anchors: this file has no handleAnchorFound call';
    issues.push({
      kind: 'unwired_plane_selector', component: 'ViroARPlaneSelector', line: (selectorWithoutRefLine ?? selectorLine)!,
      message: `<ViroARPlaneSelector> ${what}.${trap ? ` ${trap.title}.` : ''}`,
      ...(trap ? { suggestion: trap.fix } : {}),
    });
  }
  return issues;
}

const TEXTURE_PROPS = ['diffuseTexture', 'normalTexture', 'roughnessTexture', 'metalnessTexture', 'ambientOcclusionTexture', 'specularTexture', 'emissionTexture', 'reflectiveTexture'];

/** A material's keys and values, through spreads and in-file helpers that return an object literal; null when not readable. */
function materialProps(e: ts.Expression, consts: Map<string, ts.Expression>, depth = 0): Map<string, ts.Expression> | null {
  if (depth > MAX_RESOLVE_DEPTH) return null;
  let r = resolveConst(e, consts);
  if (ts.isCallExpression(r) && ts.isIdentifier(r.expression) && consts.has(r.expression.text)) {
    const fn = stripCasts(consts.get(r.expression.text)!);
    if (!ts.isArrowFunction(fn) || !ts.isExpression(fn.body)) return null;
    r = stripCasts(fn.body);
  }
  if (!ts.isObjectLiteralExpression(r)) return null;
  const props = new Map<string, ts.Expression>();
  for (const p of r.properties) {
    if (ts.isSpreadAssignment(p)) {
      const inner = materialProps(p.expression, consts, depth + 1);
      if (!inner) return null;
      for (const [k, v] of inner) props.set(k, v);
    } else if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      props.set(p.name.text, p.initializer);
    } else if (ts.isShorthandPropertyAssignment(p)) {
      props.set(p.name.text, p.name);
    } else return null;
  }
  return props;
}

/**
 * One warning per ViroMaterials.createMaterials call whose lit materials are all flat colours.
 * Silent when any material is textured, procedural (shaderModifiers) or not readable as a literal,
 * since a helper-built material may carry textures this lint cannot see.
 */
// A glass, glow or ghost material shows what is behind it, so a texture is not what it lacks.
function seeThrough(mat: Map<string, ts.Expression>, consts: Map<string, ts.Expression>): boolean {
  const literal = (key: string): ts.Expression | null => {
    const e = mat.get(key);
    return e ? stripCasts(resolveConst(e, consts)) : null;
  };
  const alpha = literal('alpha');
  if (alpha && (literalNumber(alpha) ?? 1) < 1) return true;
  const blend = literal('blendMode');
  if (blend && ts.isStringLiteralLike(blend) && (blend.text === 'Add' || blend.text === 'Screen')) return true;
  const color = literal('diffuseColor');
  if (!color || !ts.isStringLiteralLike(color)) return false;
  const c = color.text.trim().toLowerCase();
  const hex = /^#(?:[0-9a-f]{3}([0-9a-f])|[0-9a-f]{6}([0-9a-f]{2}))$/.exec(c);
  if (hex) return hex[1] ? hex[1] !== 'f' : hex[2] !== 'ff';
  const rgba = /^(?:rgba|hsla)\(.*,\s*([\d.]+)(%?)\s*\)$/.exec(c);
  return rgba ? Number(rgba[1]) < (rgba[2] ? 100 : 1) : c === 'transparent';
}

function materialWarnings(source: ts.SourceFile, consts: Map<string, ts.Expression>): StructureIssue[] {
  const issues: StructureIssue[] = [];
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (!ts.isCallExpression(n)) return;
    const callee = stripCasts(n.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'createMaterials'
        || !ts.isIdentifier(callee.expression) || callee.expression.text !== 'ViroMaterials') return;
    const arg = n.arguments[0] ? resolveConst(n.arguments[0], consts) : null;
    if (!arg || !ts.isObjectLiteralExpression(arg)) return;

    const flat: string[] = [];
    for (const p of arg.properties) {
      if (!ts.isPropertyAssignment(p) || !p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return;
      const mat = materialProps(p.initializer, consts);
      if (!mat || TEXTURE_PROPS.some(t => mat.has(t)) || mat.has('shaderModifiers')) return;
      const model = mat.get('lightingModel');
      const modelExpr = model ? stripCasts(model) : null;
      if (modelExpr && !ts.isStringLiteralLike(modelExpr)) return;
      // Constant is unlit, so a panel or label in it is meant to be flat; an unset model is Blinn.
      // A material with no colour of its own (an occluder, a bloom pass) is not a surface anyone looks at.
      if (modelExpr?.text === 'Constant' || !mat.has('diffuseColor') || seeThrough(mat, consts)) continue;
      flat.push(p.name.text);
    }
    if (flat.length === 0) return;
    const shown = flat.length > 6 ? `${flat.slice(0, 6).join(', ')} and ${flat.length - 6} more` : flat.join(', ');
    issues.push({
      kind: 'materials_untextured', component: 'ViroMaterials', line: source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1,
      message: `ViroMaterials.createMaterials gives every lit material a flat colour and no texture (${shown}). At phone distance a flat colour shows no grain, weave or sheen.`,
      suggestion: 'Give the main surfaces (floor, table, walls, wood, stone, fabric, metal) a textured material from viro\'s UI kit, e.g. ViroUI.surface("wood-floor"), drawn in code with no files. Panels, labels and small markers can stay flat.',
    });
  };
  visit(source);
  return issues;
}

const VIRO_MODULE = '@reactvision/react-viro';
// React Native style keys models write as props; on a component with a `style` prop they belong in it.
const STYLE_KEYS = new Set([
  'fontSize', 'fontFamily', 'fontWeight', 'fontStyle', 'color', 'textAlign', 'textAlignVertical', 'lineHeight', 'letterSpacing',
  'flex', 'flexDirection', 'alignItems', 'justifyContent', 'padding', 'margin', 'backgroundColor', 'borderRadius', 'borderWidth', 'borderColor',
]);
// Real Viro props that builders put on the wrong component.
const MISPLACED_PROPS: Record<string, string> = {
  castsShadow: 'castsShadow is a light prop (ViroDirectionalLight, ViroSpotLight). Objects cast shadows by default; shadowCastingBitMask={0} turns that off.',
};

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** The candidate a misspelled name most likely meant: same letters in another case, or two edits away at most. */
/**
 * A literal `materials` name no ViroMaterials.createMaterials call in the file creates. The web warns
 * and draws the default material, iOS logs an error and Android falls back silently.
 * Silent unless every name the file can use is readable here: no createMaterials call, one whose
 * argument or keys are not literal, or a relative import (which may register its own) ends the check.
 */
function materialNameWarnings(source: ts.SourceFile, consts: Map<string, ts.Expression>): StructureIssue[] {
  const created = new Set<string>();
  const uses: Array<{ name: string; tag: string; node: ts.Node }> = [];
  let readable = true;
  let calls = 0;
  for (const st of source.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && /^(\.|@\/)/.test(st.moduleSpecifier.text)
        && !st.importClause?.isTypeOnly) return [];
  }
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (ts.isCallExpression(n)) {
      const callee = stripCasts(n.expression);
      // Any other way to reach createMaterials (a destructured or renamed one) is not followed.
      if (ts.isIdentifier(callee) && callee.text === 'createMaterials') readable = false;
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'createMaterials') return;
      calls++;
      const arg = n.arguments[0] ? resolveConst(n.arguments[0], consts) : null;
      if (!arg || !ts.isObjectLiteralExpression(arg)) { readable = false; return; }
      for (const p of arg.properties) {
        if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
            && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) created.add(p.name.text);
        else readable = false;
      }
      return;
    }
    if (!ts.isJsxAttribute(n) || !ts.isIdentifier(n.name) || n.name.text !== 'materials') return;
    const init = n.initializer;
    if (!init || !ts.isJsxExpression(init) || !init.expression) return;
    const tag = n.parent.parent.tagName.getText(source);
    const value = resolveConst(init.expression, consts);
    for (const el of ts.isArrayLiteralExpression(value) ? value.elements : [value]) {
      const e = stripCasts(el);
      if (ts.isStringLiteralLike(e)) uses.push({ name: e.text, tag, node: n });
    }
  };
  visit(source);
  if (!readable || calls === 0) return [];
  const issues: StructureIssue[] = [];
  const seen = new Set<string>();
  for (const u of uses) {
    // The UI kit registers its own names, with this prefix.
    if (created.has(u.name) || u.name.startsWith('viroUI') || seen.has(u.name)) continue;
    seen.add(u.name);
    const near = closestName(u.name, created);
    issues.push({
      kind: 'unknown_material_name', component: u.tag, prop: 'materials',
      line: source.getLineAndCharacterOfPosition(u.node.getStart(source)).line + 1,
      message: `materials names "${u.name}", which no ViroMaterials.createMaterials call in this file creates. The web preview draws the default material with a warning, iOS logs an "Unknown Material Name" error and Android falls back without one.`,
      suggestion: near ? `Did you mean "${near}"?` : 'Create it with ViroMaterials.createMaterials before the scene renders, or use a name the file creates.',
    });
  }
  return issues;
}

function closestName(name: string, candidates: Iterable<string>): string | undefined {
  const lower = name.toLowerCase();
  let best: { name: string; d: number } | undefined;
  for (const c of candidates) {
    if (c.toLowerCase() === lower) return c;
    const d = editDistance(lower, c.toLowerCase());
    if (d <= 2 && name.length >= 4 && (!best || d < best.d)) best = { name: c, d };
  }
  return best?.name;
}

// Read by both native bridges (VRTMaterialManager.mm, MaterialManager.java) but missing from viro's ViroMaterial type.
const MATERIAL_KEYS_NOT_TYPED = ['transparencyMode', 'shaderUniforms'];

type ApiNameKind = 'unknown_export' | 'unknown_material_key' | 'unknown_animation_property';
interface ApiNameIssue { kind: ApiNameKind; component: string; prop: string; line: number; message: string; suggestion?: string }

/**
 * Names Viro does not have: imports the package does not export, ViroMaterials keys and
 * ViroAnimations properties. Each check is skipped when the index lacks the list it needs.
 */
function apiNameIssues(
  source: ts.SourceFile,
  consts: Map<string, ts.Expression>,
  aliases: Map<string, TypeAlias>,
  exported: string[] | null,
): ApiNameIssue[] {
  const issues: ApiNameIssue[] = [];
  const lineOf = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
  const membersOf = (name: string) => {
    const a = aliases.get(name);
    return a?.kind === 'object' && Object.keys(a.members).length > 0 ? a.members : null;
  };
  const materialKeys = membersOf('ViroMaterial');
  const animationKeys = membersOf('ViroRegisterableAnimation');
  const animatedProps = animationKeys?.['properties'] ? objectTypeMembers(animationKeys['properties']) : null;
  const exports = exported ? new Set(exported) : null;

  const unknownKeys = (obj: ts.Expression, known: Record<string, string>, kind: ApiNameKind, component: string, what: string, prefix = '', alsoRead: string[] = []) => {
    const props = materialProps(obj, consts);
    if (!props) return;
    // Native compares material keys case-insensitively.
    const accepted = new Set([...Object.keys(known), ...alsoRead].map(k => (kind === 'unknown_material_key' ? k.toLowerCase() : k)));
    for (const [key, value] of props) {
      if (accepted.has(kind === 'unknown_material_key' ? key.toLowerCase() : key)) continue;
      const near = closestName(key, Object.keys(known));
      issues.push({
        kind, component, prop: prefix + key, line: lineOf(value),
        message: `${what} has no "${prefix}${key}".`,
        suggestion: near ? `Did you mean "${prefix}${near}"?` : `Its keys include ${Object.keys(known).slice(0, 12).join(', ')}${Object.keys(known).length > 12 ? ` and ${Object.keys(known).length - 12} more` : ''}.`,
      });
    }
  };

  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (exports && ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === VIRO_MODULE) {
      const named = n.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          const name = (el.propertyName ?? el.name).text;
          if (exports.has(name)) continue;
          const near = closestName(name, exports);
          issues.push({
            kind: 'unknown_export', component: VIRO_MODULE, prop: name, line: lineOf(el),
            message: `${VIRO_MODULE} does not export "${name}".`,
            suggestion: near ? `Did you mean "${near}"?` : `Look the name up with ${P}_search or ${P}_list_components.`,
          });
        }
      }
      return;
    }
    if (!ts.isCallExpression(n)) return;
    const callee = stripCasts(n.expression);
    if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return;
    const arg = n.arguments[0] ? resolveConst(n.arguments[0], consts) : null;
    if (!arg || !ts.isObjectLiteralExpression(arg)) return;
    const owner = `${callee.expression.text}.${callee.name.text}`;
    const known = owner === 'ViroMaterials.createMaterials' ? materialKeys
      : owner === 'ViroAnimations.registerAnimations' ? animationKeys : null;
    if (!known) return;
    for (const p of arg.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      if (owner === 'ViroMaterials.createMaterials') {
        unknownKeys(p.initializer, known, 'unknown_material_key', 'ViroMaterials', 'A ViroMaterials material', '', MATERIAL_KEYS_NOT_TYPED);
        continue;
      }
      // An animation chain (an array or a name) holds no keys of its own.
      const anim = materialProps(p.initializer, consts);
      if (!anim) continue;
      unknownKeys(p.initializer, known, 'unknown_animation_property', 'ViroAnimations', 'A registered animation');
      const animated = anim.get('properties');
      if (animated && animatedProps) unknownKeys(animated, animatedProps, 'unknown_animation_property', 'ViroAnimations', 'An animation', 'properties.');
    }
  };
  visit(source);
  return issues;
}

// ─── Tool registration ────────────────────────────────────────────────────────

interface SceneAssets {
  local:  { path: string; line: number; kind: string }[];
  remote: { uri: string; line: number }[];
}

/** Static `require('...')` targets and literal `{ uri: '...' }` values. */
function findSceneAssets(source: ts.SourceFile): SceneAssets {
  const local: SceneAssets['local'] = [];
  walkRequires(source, (p, line) => {
    const ext = p.split('.').pop()?.toLowerCase() ?? '';
    let kind = 'other';
    if (['glb', 'gltf', 'vrx', 'obj', 'fbx'].includes(ext))      kind = '3D model';
    else if (['png', 'jpg', 'jpeg', 'webp'].includes(ext))        kind = 'texture/image';
    else if (['mp3', 'wav', 'm4a', 'ogg'].includes(ext))          kind = 'audio';
    else if (['mp4', 'mov', 'webm'].includes(ext))                kind = 'video';
    else if (ext === 'json')                                       kind = 'data';
    local.push({ path: p, line, kind });
  });

  const remote: SceneAssets['remote'] = [];
  const visitNode = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      for (const prop of n.properties) {
        if (ts.isPropertyAssignment(prop)
            && ts.isIdentifier(prop.name) && prop.name.text === 'uri'
            && ts.isStringLiteralLike(prop.initializer)) {
          const lc = source.getLineAndCharacterOfPosition(prop.getStart(source));
          remote.push({ uri: prop.initializer.text, line: lc.line + 1 });
        }
      }
    }
    ts.forEachChild(n, visitNode);
  };
  ts.forEachChild(source, visitNode);
  return { local, remote };
}

interface PlatformReport {
  platform:    string;
  unsupported: { feature: string; reasons: { reason: string; line: number }[]; notes: string }[];
}

// A row's notes describe where the feature works, so a platform that lacks it gets them only when they name that platform.
const PLATFORM_NAMES: Record<string, RegExp> = { ios: /\biOS\b|ARKit/, android: /Android|ARCore/, quest: /Quest/, visionos: /visionOS/ };
const notesAbout = (notes: string, platform: string) => (PLATFORM_NAMES[platform]?.test(notes) ? notes : '');

/** Matrix features the scene's components and props touch, and which targets lack them. Null when the matrix is missing. */
function checkPlatformSupport(
  source: ts.SourceFile,
  platforms: Platform | Platform[] | undefined,
): { features_used: string[]; reports: PlatformReport[]; labels: Record<string, string> } | null {
  const matrix = getMatrix();
  if (!matrix) return null;
  const map = getFeatureMap();

  // Only `undefined` falls back to the full matrix, so an explicit empty
  // array still means "report on nothing".
  const targets: Platform[] =
    platforms === undefined ? (matrix.platforms as Platform[])
    : Array.isArray(platforms) ? platforms
    : [platforms];

  const featuresUsed = new Map<string, { reason: string; line: number }[]>();
  walkJsx(source, (u) => {
    const compFeatures = map.components[u.tag];
    if (compFeatures) {
      for (const f of compFeatures) {
        (featuresUsed.get(f) ?? featuresUsed.set(f, []).get(f))!.push({
          reason: `<${u.tag}>`, line: u.line,
        });
      }
    }
    for (const a of u.attrs) {
      const propFeatures = map.props[a.name];
      if (propFeatures) {
        for (const f of propFeatures) {
          (featuresUsed.get(f) ?? featuresUsed.set(f, []).get(f))!.push({
            reason: `${u.tag}.${a.name}`, line: u.line,
          });
        }
      }
    }
  });

  const reports: PlatformReport[] = targets.map((p) => {
    const unsupported: PlatformReport['unsupported'] = [];
    for (const [feat, reasons] of featuresUsed) {
      const row = matrix.features.find(x => x.feature === feat);
      if (row && !row.support[p]) unsupported.push({ feature: feat, reasons, notes: notesAbout(row.notes, p) });
    }
    return { platform: p, unsupported };
  });
  return { features_used: [...featuresUsed.keys()], reports, labels: matrix.platform_labels };
}

const ISSUE_KINDS = [
  'unknown_component', 'unknown_prop', 'web_only_prop', 'invalid_value', 'invalid_child', 'parse_error', 'spread_skipped',
  'unwired_plane_selector', 'text_too_small', 'text_low_resolution', 'text_clipped', 'scaled_physics_collider', 'thin_physics_box', 'constant_physics_velocity',
  'materials_untextured', 'unknown_material_name', 'unknown_export', 'unknown_material_key', 'unknown_animation_property',
] as const;

export interface SceneIssue {
  level:     'error' | 'warning';
  kind:      (typeof ISSUE_KINDS)[number];
  component?: string;
  prop?:     string;
  line:      number;
  column?:   number;
  message:   string;
  suggestion?: string;
}

// Both native bridges read uvCoordinates as four flat numbers: Android throws on any other length, iOS logs
// an error and ignores it, and the web ignores it. viro 3.4.0 types ViroQuad's as nested, so this does not
// go by the stored type.
const UV_COMPONENTS = new Set(['ViroQuad', 'ViroPolygon', 'ViroSurface']);
const UV_SUGGESTION = 'Write four numbers, [u0, v0, u1, v1]: uvCoordinates={[0, 0, 4, 4]} repeats the texture 4 times each way (with wrapS and wrapT "Repeat" on the material). If TypeScript asks for the nested form (viro 3.4.0), keep the flat one with a cast: Android throws on the nested one and iOS and the web ignore it.';

// Both native bridges read spawnBehavior.emissionBurst as an array of bursts. viro 3.4.0 types it as one
// burst, and Android throws on that, killing the app the moment the emitter mounts; iOS and the web drop it.
const BURST_SUGGESTION = 'Write the bursts as an array, even for one: emissionBurst: [{ time: 0, min: 20, max: 24, cycles: 1 }]. If TypeScript asks for a single burst (viro 3.4.0), keep the array with a cast: Android crashes on the single one, and iOS and the web skip it.';

function burstProblem(e: ts.Expression, consts: Map<string, ts.Expression>): string | null {
  const r = stripCasts(resolveConst(e, consts));
  if (!ts.isObjectLiteralExpression(r)) return null;
  const burst = r.properties.find((p): p is ts.PropertyAssignment =>
    ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'emissionBurst');
  if (!burst) return null;
  return ts.isObjectLiteralExpression(stripCasts(resolveConst(burst.initializer, consts)))
    ? 'a spawnBehavior whose emissionBurst is one burst; expected an array of bursts'
    : null;
}

function uvProblem(e: ts.Expression, consts: Map<string, ts.Expression>): string | null {
  const r = stripCasts(resolveConst(e, consts));
  if (!ts.isArrayLiteralExpression(r) || r.elements.some(x => ts.isSpreadElement(x))) return null;
  if (r.elements.some(x => ts.isArrayLiteralExpression(stripCasts(resolveConst(x, consts))))) return 'a nested array; expected four numbers [u0, v0, u1, v1]';
  if (r.elements.length !== 4) return `${r.elements.length} element${r.elements.length === 1 ? '' : 's'}; expected four numbers [u0, v0, u1, v1]`;
  return null;
}

/** validate_scene's issues for one file. Throws when the source cannot be parsed at all. */
export function lintScene(tsx: string, db: StarterDb, ctx?: LintContext): { issues: SceneIssue[]; unlistedParseErrors: number; source: ts.SourceFile } {
  const issues: SceneIssue[] = [];
  const source = parseTsx(tsx);

  // The checks below still run: the recovered tree drops what it cannot
  // parse rather than inventing tags or props, so what they report was written.
  const parseErrors = syntaxErrors(tsx);
  for (const p of parseErrors.slice(0, MAX_PARSE_ERRORS)) {
    issues.push({ level: 'error', kind: 'parse_error', line: p.line, column: p.column, message: p.message });
  }
  const unlistedParseErrors = Math.max(0, parseErrors.length - MAX_PARSE_ERRORS);

  const components = buildComponentIndex(db);
  const known = knownComponentNames(db, components);
  // Build set of allowed prop names per component (incl. event names)
  const allowedPropsByComponent = new Map<string, Set<string>>();
  for (const [name, api] of components.entries()) {
    const set = new Set<string>();
    for (const p of api.props)  set.add(p.name);
    for (const e of api.events) set.add(e.name);
    allowedPropsByComponent.set(name, set);
  }

  const locallyBound = locallyBoundNames(source);
  const consts = constInitializers(source);
  const aliases = new Map(Object.entries(readIndexMeta<Record<string, TypeAlias>>(db, 'type_aliases') ?? {}));

  walkJsx(source, (u) => {
    if (!u.tag.startsWith('Viro') && !u.tag.startsWith('Studio')) return;

    // viro 3.4.0's bridges take only a Viro3DObject inside a ViroPortal: Android throws (the app dies as
    // the scene opens) and iOS logs an error. The web renderer takes anything.
    const up = jsxParent(u.node);
    if (up && 'parent' in up && getJsxTag(up.parent) === 'ViroPortal' && u.tag !== 'Viro3DObject') {
      issues.push({
        level: 'error', kind: 'invalid_child',
        component: u.tag, line: u.line,
        message: `<${u.tag}> inside <ViroPortal>: on a device a ViroPortal takes only a Viro3DObject, and Android crashes on any other child`,
        suggestion: 'Make the window a Viro3DObject: a model of a transparent 1 x 1 m plane facing +Z, with scale={[width, height, 1]}.',
      });
    }

    const api = components.get(u.tag);
    if (!api) {
      // A caller's own `Viro`-prefixed wrapper is not an unknown component, and
      // a real one with no props in the index cannot have its props checked.
      if (locallyBound.has(u.tag) || known.has(u.tag)) return;
      const suggestion = suggestComponent(u.tag, known);
      issues.push({
        level: 'error', kind: 'unknown_component',
        component: u.tag, line: u.line,
        message: `Unknown component "${u.tag}"`,
        ...(suggestion ? { suggestion: `Did you mean "${suggestion}"?` } : {}),
      });
      return;
    }

    const allowed = allowedPropsByComponent.get(u.tag);
    if (!allowed || allowed.size === 0) return; // no schema → can't validate, skip

    // The kit's ring gives a ViroPolygon its vertices and holes, which are known props.
    const unchecked = u.spreads.filter((sp) => !(u.tag === 'ViroPolygon' && /^ViroUI\.ring\(/.test(sp)));
    if (unchecked.length > 0) {
      issues.push({
        level: 'warning', kind: 'spread_skipped',
        component: u.tag, line: u.line,
        message: `Spread attribute(s) on <${u.tag}>; can't validate ${unchecked.length} prop${unchecked.length === 1 ? '' : 's'} passed via spread.`,
      });
    }

    const webOnly = new Set([...(api.web?.props ?? []), ...(api.web?.events ?? [])].map(p => p.name).filter(n => !allowed.has(n)));
    const types = new Map(api.props.map(p => [p.name, p.type]));

    for (const a of u.attrs) {
      // Common React intrinsics that aren't in component schemas
      if (a.name === 'key' || a.name === 'ref' || a.name === 'children') continue;
      if (webOnly.has(a.name)) {
        issues.push({
          level: 'warning', kind: 'web_only_prop',
          component: u.tag, prop: a.name, line: u.line,
          message: `<${u.tag}> prop "${a.name}" is only read on the web renderer.`,
        });
      } else if (!allowed.has(a.name)) {
        const styleKey = allowed.has('style') && STYLE_KEYS.has(a.name);
        const near = styleKey ? undefined
          : closestName(a.name, allowed) ?? [...allowed].find(p => p.toLowerCase().startsWith(a.name.toLowerCase().slice(0, 4)));
        const suggestion = styleKey ? `It is a style key: style={{ ${a.name}: ... }}.`
          : MISPLACED_PROPS[a.name] ?? (near ? `Did you mean "${near}"?` : undefined);
        issues.push({
          level: api.open ? 'warning' : 'error', kind: 'unknown_prop',
          component: u.tag, prop: a.name, line: u.line,
          message: api.open
            ? `<${u.tag}> has no listed prop "${a.name}"; its props include a type this index cannot list, so it may still be valid`
            : `<${u.tag}> has no prop "${a.name}"`,
          ...(suggestion ? { suggestion } : {}),
        });
      } else {
        const isUv = a.name === 'uvCoordinates' && UV_COMPONENTS.has(u.tag);
        const uv = isUv && a.expr ? uvProblem(a.expr, consts) : null;
        const burst = a.name === 'spawnBehavior' && u.tag === 'ViroParticleEmitter' && a.expr ? burstProblem(a.expr, consts) : null;
        const type = types.get(a.name);
        const problem = isUv ? uv : burst ?? (type && a.expr ? valueProblem(a.expr, shapeOf(type, aliases), aliases, consts) : null);
        if (problem) {
          issues.push({
            level: 'error', kind: 'invalid_value',
            component: u.tag, prop: a.name, line: a.line,
            message: `<${u.tag}> ${a.name} is ${problem}`,
            ...(uv ? { suggestion: UV_SUGGESTION } : burst ? { suggestion: BURST_SUGGESTION } : {}),
          });
        }
      }
    }
  });

  for (const s of apiNameIssues(source, consts, aliases, withKitExports(readIndexMeta<string[]>(db, 'exports')))) issues.push({ level: 'error', ...s });
  for (const s of [...structureWarnings(source, tsx, consts, importedTextComponents(source, ctx)), ...materialWarnings(source, consts), ...materialNameWarnings(source, consts)]) issues.push({ level: 'warning', ...s });
  return { issues, unlistedParseErrors, source };
}

export function registerSceneTools(server: McpServer, db: StarterDb): void {

  // ── validate_scene ────────────────────────────────────────────────────────
  server.registerTool(`${P}_validate_scene`, {
    title: 'Validate a ViroReact Scene Snippet',
    description: `Parses a TSX scene snippet, walks every Viro*/Studio* JSX element, and validates its props/attributes against the AST-extracted component schemas indexed in the KB.

Returns a structured list of issues:
  - unknown_component  (e.g. <ViroBoxen ...> — typo)
  - unknown_prop       (e.g. <ViroBox positoin={...} /> — typo)
  - web_only_prop      (warning: a prop only the web renderer reads)
  - invalid_value      (a literal value of the wrong shape, e.g. scale="0.5", a 2-element position, physicsBody type "Rigid")
  - invalid_child      (a child native refuses, e.g. anything but a Viro3DObject inside a ViroPortal)
  - parse_error        (malformed input)
  - unknown_export, unknown_material_key, unknown_animation_property (a name @reactvision/react-viro does not export, a ViroMaterials key or a ViroAnimations property Viro does not read)
  - warnings for scenes that validate but do not behave: unwired_plane_selector, text_too_small, text_low_resolution, text_clipped, scaled_physics_collider, thin_physics_box, constant_physics_velocity, materials_untextured, unknown_material_name (a literal materials name the file never creates)

Note: this is a name-and-shape lint, not a full type checker. Values are checked only where the file writes them as literals, and unknown_prop is a warning on a component whose props could not all be listed. Use tsc for type validation.

Also reports which target platforms do not support a component or platform-significant prop the scene uses (e.g. shaderModifiers, physicsBody, morphTargets), checked against the platform support matrix. \`platforms\` narrows that report. To check one component, pass a one-line scene such as \`export default () => <ViroARImageMarker />;\`. To look up a feature by name, read ${P}_get_platform_matrix.

Also lists the assets the scene needs: local files from static \`require('...')\` calls (3D models, textures, sounds, 360 images) that must exist in the project, which this check cannot see, and remote \`{ uri: '...' }\` URLs.

Input must be TSX source. A Studio scene must be converted to TSX first (the hosted server's ${P}_studio_to_tsx does that).

Args:
  - tsx: The scene source to validate. Pass the TSX text itself, not a file path: the whole file as written, since a trimmed copy hides the warnings in what it leaves out.
  - platforms (optional, defaults to all): one of 'ios' | 'android' | 'quest' | 'visionos', or an array of them`,
    inputSchema: z.object({
      tsx: z.string({ error: whenMissing(TSX_REQUIRED) }).min(1, TSX_REQUIRED),
      platforms: z.union([z.enum(PLATFORM_VALUES), z.array(z.enum(PLATFORM_VALUES)).max(10)]).optional(),
    }, { error: unknownArgument(`Unknown argument. ${P}_validate_scene takes \`tsx\` and optional \`platforms\`. ${CANNOT_READ_FILES} To check one component, pass a one-line scene such as \`export default () => <ViroARImageMarker />;\` as \`tsx\`. To look up a feature by name, read ${P}_get_platform_matrix, which lists every feature row.`) }).strict(),
    outputSchema: z.object({
      errors:   z.number(),
      warnings: z.number(),
      issues:   z.array(z.object({
        level:      z.enum(['error', 'warning']),
        kind:       z.enum(ISSUE_KINDS),
        component:  z.string().optional(),
        prop:       z.string().optional(),
        line:       z.number(),
        column:     z.number().optional(),
        message:    z.string(),
        suggestion: z.string().optional(),
      })),
      assets: z.object({
        local:  z.array(z.object({ path: z.string(), line: z.number(), kind: z.string() })),
        remote: z.array(z.object({ uri: z.string(), line: z.number() })),
      }),
      index_note: z.string().optional().describe('Set when the knowledge index predates some checks, which are then skipped.'),
      platform_support: z.object({
        features_used: z.array(z.string()),
        reports: z.array(z.object({
          platform:    z.string(),
          unsupported: z.array(z.object({
            feature: z.string(),
            reasons: z.array(z.object({ reason: z.string(), line: z.number() })),
            notes:   z.string(),
          })),
        })),
      }).optional(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ tsx, platforms }) => {
    let linted: ReturnType<typeof lintScene>;
    try { linted = lintScene(tsx, db); }
    catch (e) {
      return { content: [{ type: 'text', text: `Parse error: ${(e as Error).message}` }], isError: true };
    }
    const { issues, unlistedParseErrors, source } = linted;

    const errors   = issues.filter(i => i.level === 'error').length;
    const warnings = issues.filter(i => i.level === 'warning').length;
    const indexNote = readIndexMeta(db, 'type_aliases') === null ? STALE_INDEX_NOTE : undefined;

    const lines: string[] = [`# Scene validation — ${errors} error${errors !== 1 ? 's' : ''}, ${warnings} warning${warnings !== 1 ? 's' : ''}\n`];
    if (issues.length === 0) {
      lines.push(`✅ No issues found.`);
    } else {
      for (const i of issues) {
        const icon = i.level === 'error' ? '❌' : '⚠';
        const sug = i.suggestion ? ` — ${i.suggestion}` : '';
        const loc = i.column !== undefined ? `${i.line}:${i.column}` : `${i.line}`;
        lines.push(`- ${icon} **L${loc}** [${i.kind}] ${i.message}${sug}`);
      }
      if (unlistedParseErrors > 0) {
        lines.push(`- ${unlistedParseErrors} more parse error${unlistedParseErrors !== 1 ? 's' : ''} not listed: fix the first ones and validate again.`);
      }
    }

    if (indexNote) lines.push(`\n_Note: ${indexNote}_`);

    const support = checkPlatformSupport(source, platforms);
    if (support) {
      lines.push(`\n## Platform support\n`);
      if (support.features_used.length === 0) {
        lines.push(`✅ No platform-significant features detected in this scene.`);
      } else if (support.reports.length === 0) {
        lines.push(`No target platforms requested.`);
      } else {
        for (const r of support.reports) {
          const lbl = support.labels[r.platform] ?? r.platform;
          if (r.unsupported.length === 0) {
            lines.push(`- **${lbl}**: ✅ all features supported`);
            continue;
          }
          lines.push(`- **${lbl}**:`);
          for (const u of r.unsupported) {
            lines.push(`  - ❌ **${u.feature}** — used by ${u.reasons.map(x => `\`${x.reason}\` (L${x.line})`).join(', ')}${u.notes ? ` _(note: ${u.notes})_` : ''}`);
          }
        }
      }
    }

    const assets = findSceneAssets(source);
    if (assets.local.length > 0) {
      lines.push(`\n## Local files to provide (\`require(...)\`)\n`);
      lines.push(`This check cannot see the project's files. Each one must exist at its path, relative to this file, or the app does not build ("Unable to resolve module"). For one the project does not have, tell the developer which file to add.\n`);
      for (const a of assets.local) lines.push(`- L${a.line} · _${a.kind}_ — \`${a.path}\``);
    }
    if (assets.remote.length > 0) {
      lines.push(`\n## Remote URIs\n`);
      for (const r of assets.remote) lines.push(`- L${r.line} — \`${r.uri}\``);
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        errors, warnings, issues, assets,
        ...(indexNote ? { index_note: indexNote } : {}),
        ...(support ? { platform_support: { features_used: support.features_used, reports: support.reports } } : {}),
      },
    };
  });
}
