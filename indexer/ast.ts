/**
 * ast.ts — Extract a component's public API surface (props + events) from
 * its TypeScript source, using the TypeScript compiler API.
 *
 * The extractor is intentionally pragmatic: if anything fails it returns
 * `null` so the indexer can carry on. The resulting JSON is stored in the
 * files table's `props_json` and `events_json` columns and consumed by
 * the components tools at runtime.
 */
import ts from 'typescript';

export interface ExtractedProp {
  name:         string;
  type:         string;
  optional:     boolean;
  default?:     string;
  description?: string;
  since?:       string;
}

export interface ExtractedEvent {
  name:         string;
  signature:    string;
  description?: string;
}

export interface ExtractedApi {
  /** Source path the extraction came from (relative). Useful for debugging. */
  source_path?: string;
  /** Name of the Props type/interface that was parsed. */
  props_type?:  string;
  props:        ExtractedProp[];
  events:       ExtractedEvent[];
  /** The props type references something the extractor cannot resolve, so the list is incomplete. */
  open?:        boolean;
}

export interface ExtractedMembers { props: ExtractedProp[]; events: ExtractedEvent[] }

/** The shared prop types from AR/ViroCommonProps.ts, resolved once by the indexer. */
export interface NamedApis { ViroCommonProps?: ExtractedMembers; ViroObjectProps?: ExtractedMembers }

export type TypeAlias =
  | { kind: 'tuple3' }
  | { kind: 'enum'; values: string[] }
  | { kind: 'object'; members: Record<string, string> };

// Not read from react-native's types: the ViewProps a scene plausibly writes on a Viro component.
export const RN_VIEW_PROPS = [
  'style', 'testID', 'nativeID', 'pointerEvents', 'onLayout', 'accessible', 'accessibilityLabel',
  'accessibilityHint', 'accessibilityRole', 'hitSlop', 'collapsable', 'id',
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function nodeText(node: ts.Node, src: ts.SourceFile): string {
  return node.getText(src).replace(/\s+/g, ' ').trim();
}

function getJsDocCommentText(node: ts.Node): string | undefined {
  const jsDocs = (ts as unknown as { getJSDocCommentsAndTags(n: ts.Node): ts.Node[] }).getJSDocCommentsAndTags(node);
  if (!jsDocs || jsDocs.length === 0) return undefined;
  for (const d of jsDocs) {
    if (ts.isJSDoc(d)) {
      const c = typeof d.comment === 'string' ? d.comment : Array.isArray(d.comment) ? d.comment.map(p => ('text' in p ? p.text : '')).join('') : '';
      if (c) return c.trim();
    }
  }
  return undefined;
}

function getSinceTag(node: ts.Node): string | undefined {
  const tags = ts.getJSDocTags(node);
  for (const t of tags) {
    if (t.tagName.text === 'since') {
      return typeof t.comment === 'string' ? t.comment.trim() : undefined;
    }
  }
  return undefined;
}

/**
 * Find a candidate Props type/interface for a component file.
 * Preference order:
 *   1. Type/interface named <Basename>Props (e.g. ViroBoxProps)
 *   2. Type/interface named "Props"
 *   3. The type argument of the first `extends Component<X>` or `extends React.Component<X>`
 *   4. The type argument of `extends React.PureComponent<X>` / `extends PureComponent<X>`
 */
function findPropsType(src: ts.SourceFile, basename: string): { name: string; node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration } | null {
  const target = `${basename}Props`;
  let firstPropsAlias:    { name: string; node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration } | null = null;
  let exactMatch:         { name: string; node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration } | null = null;

  ts.forEachChild(src, (node) => {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      const n = node.name.text;
      if (n === target) exactMatch = { name: n, node };
      else if (n === 'Props' && !firstPropsAlias) firstPropsAlias = { name: n, node };
      else if (n.endsWith('Props') && !firstPropsAlias) firstPropsAlias = { name: n, node };
    }
  });

  if (exactMatch)      return exactMatch;
  if (firstPropsAlias) return firstPropsAlias;

  // Fallback: scan classes extending Component<X>
  let classGeneric: { name: string; node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration } | null = null;
  ts.forEachChild(src, (node) => {
    if (classGeneric) return;
    if (!ts.isClassDeclaration(node) || !node.heritageClauses) return;
    for (const clause of node.heritageClauses) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const t of clause.types) {
        const args = t.typeArguments;
        if (!args || args.length === 0) continue;
        const arg = args[0]!;
        if (ts.isTypeReferenceNode(arg) && ts.isIdentifier(arg.typeName)) {
          // Resolve the typeName to its declaration in the same source file
          const refName = arg.typeName.text;
          ts.forEachChild(src, (sib) => {
            if (classGeneric) return;
            if ((ts.isTypeAliasDeclaration(sib) || ts.isInterfaceDeclaration(sib)) && sib.name.text === refName) {
              classGeneric = { name: refName, node: sib };
            }
          });
        }
      }
    }
  });

  return classGeneric;
}

/**
 * Walk a TypeNode and pull out PropertySignature members from any
 * TypeLiteral inside (handles intersection types like `Foo & { ... }`).
 */
function collectMembersFromType(typeNode: ts.TypeNode): ts.TypeElement[] {
  const out: ts.TypeElement[] = [];
  const visit = (t: ts.TypeNode): void => {
    if (ts.isTypeLiteralNode(t)) {
      out.push(...t.members);
    } else if (ts.isIntersectionTypeNode(t)) {
      for (const sub of t.types) visit(sub);
    } else if (ts.isParenthesizedTypeNode(t)) {
      visit(t.type);
    }
  };
  visit(typeNode);
  return out;
}

/**
 * Extract members from a Props alias or interface.
 */
function getMembers(node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration): ts.TypeElement[] {
  if (ts.isInterfaceDeclaration(node)) {
    // Direct members only — we don't follow heritage to avoid pulling React.Component bag.
    return [...node.members];
  }
  return collectMembersFromType(node.type);
}

/**
 * Parse a Props type and produce ExtractedProp[].
 */
function extractMembers(members: ts.TypeElement[], src: ts.SourceFile): ExtractedProp[] {
  const props: ExtractedProp[] = [];
  for (const m of members) {
    if (!ts.isPropertySignature(m)) continue;
    if (!m.name || !ts.isIdentifier(m.name)) continue;
    const name = m.name.text;
    const optional = !!m.questionToken;
    const type = m.type ? nodeText(m.type, src) : 'unknown';
    const description = getJsDocCommentText(m);
    const since = getSinceTag(m);
    const prop: ExtractedProp = { name, type, optional };
    if (description) prop.description = description;
    if (since)       prop.since = since;
    props.push(prop);
  }
  return props;
}

/** Detect event props by `^on[A-Z]` naming convention. */
function isEventProp(name: string): boolean {
  return /^on[A-Z]/.test(name);
}

function splitPropsAndEvents(all: ExtractedProp[]): { props: ExtractedProp[]; events: ExtractedEvent[] } {
  const props: ExtractedProp[] = [];
  const events: ExtractedEvent[] = [];
  for (const p of all) {
    if (isEventProp(p.name)) {
      const e: ExtractedEvent = { name: p.name, signature: p.type };
      if (p.description) e.description = p.description;
      events.push(e);
    } else {
      props.push(p);
    }
  }
  return { props, events };
}

function viewPropMembers(): ExtractedMembers {
  return splitPropsAndEvents(RN_VIEW_PROPS.map(name => ({ name, type: `ViewProps["${name}"]`, optional: true })));
}

const PASS_THROUGH_TYPES = new Set(['Omit', 'Pick', 'Partial']);

/**
 * Named types a props declaration takes members from: the references in an
 * intersection (through the first argument of Omit/Pick/Partial) or an
 * interface's heritage. `open` is set for anything else that can add members
 * (a qualified name, a union, an index signature).
 */
function referencedTypeNames(node: ts.TypeAliasDeclaration | ts.InterfaceDeclaration): { names: string[]; open: boolean } {
  const names: string[] = [];
  let open = false;
  const visitRef = (name: string, args: ts.NodeArray<ts.TypeNode> | undefined): void => {
    if (PASS_THROUGH_TYPES.has(name) && args?.[0]) visit(args[0]);
    else names.push(name);
  };
  const visit = (t: ts.TypeNode): void => {
    if (ts.isTypeLiteralNode(t)) {
      if (t.members.some(ts.isIndexSignatureDeclaration)) open = true;
    } else if (ts.isIntersectionTypeNode(t)) {
      t.types.forEach(visit);
    } else if (ts.isParenthesizedTypeNode(t)) {
      visit(t.type);
    } else if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
      visitRef(t.typeName.text, t.typeArguments);
    } else {
      open = true;
    }
  };
  if (ts.isTypeAliasDeclaration(node)) {
    visit(node.type);
  } else {
    if (node.members.some(ts.isIndexSignatureDeclaration)) open = true;
    for (const clause of node.heritageClauses ?? []) {
      for (const e of clause.types) {
        if (ts.isIdentifier(e.expression)) visitRef(e.expression.text, e.typeArguments);
        else open = true;
      }
    }
  }
  return { names, open };
}

/** Appends `extra` members whose names are not taken yet; earlier ones win. */
function mergeMembers(into: ExtractedMembers, extra: ExtractedMembers): void {
  const props  = new Set(into.props.map(p => p.name));
  const events = new Set(into.events.map(e => e.name));
  for (const p of extra.props)  if (!props.has(p.name))   { props.add(p.name);  into.props.push(p); }
  for (const e of extra.events) if (!events.has(e.name)) { events.add(e.name); into.events.push(e); }
}

/**
 * Whether the class declared in this already-parsed source extends the
 * named identifier directly (e.g. `class ViroBox extends ViroBase<{}>`).
 * Exported for testing; extractApi calls this on its own already-parsed
 * sourceFile rather than re-parsing.
 */
export function classExtendsIdentifier(sourceFile: ts.SourceFile, identifierName: string): boolean {
  let result = false;
  ts.forEachChild(sourceFile, (node) => {
    if (result || !ts.isClassDeclaration(node) || !node.heritageClauses) return;
    for (const clause of node.heritageClauses) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const t of clause.types) {
        if (ts.isIdentifier(t.expression) && t.expression.text === identifierName) result = true;
      }
    }
  });
  return result;
}

/**
 * Extract members of a SPECIFICALLY NAMED type alias/interface (not the
 * "guess from filename" heuristic findPropsType uses) — for pulling
 * ViroCommonProps/ViroObjectProps out of AR/ViroCommonProps.ts once, up
 * front, so their members can be merged into every ViroBase subclass's own
 * extraction (see extractApi's `common` parameter and why: ViroBase<T>'s own
 * heritage is `extends React.Component<ViroBaseProps & T>` — the common
 * props arrive via the base class's generic parameter, not via `interface X
 * extends Y`, so findPropsType/getMembers (which deliberately don't follow
 * heritage) never see them on the subclass itself).
 */
export function extractNamedType(
  source: string,
  filename: string,
  typeName: string,
): ExtractedMembers | null {
  try {
    const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let found: ts.TypeAliasDeclaration | ts.InterfaceDeclaration | null = null;
    ts.forEachChild(sourceFile, (node) => {
      if (found) return;
      if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === typeName) {
        found = node;
      }
    });
    if (!found) return null;
    const members = getMembers(found);
    if (members.length === 0) return null;
    const result = splitPropsAndEvents(extractMembers(members, sourceFile));
    // ViroCommonProps is `Omit<ViewProps, "onClick"> & {...}`.
    if (referencedTypeNames(found).names.includes('ViewProps')) mergeMembers(result, viewPropMembers());
    return result;
  } catch {
    return null;
  }
}

function stringLiteralUnion(t: ts.TypeNode): string[] | null {
  if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) return [t.literal.text];
  if (!ts.isUnionTypeNode(t)) return null;
  const out: string[] = [];
  for (const m of t.types) {
    const v = stringLiteralUnion(m);
    if (!v) return null;
    out.push(...v);
  }
  return out;
}

/**
 * Exported type aliases a scene's literal values can be checked against: a
 * tuple of three numbers, a union of string literals, or an object type
 * (member name to its type text).
 */
/**
 * Members of an object type, an intersection of them, or a union of them. In a union a
 * member's string-literal values are merged; a member whose branches disagree otherwise is dropped.
 */
function objectAliasMembers(t: ts.TypeNode, sf: ts.SourceFile): Record<string, string> | null {
  if (ts.isParenthesizedTypeNode(t)) return objectAliasMembers(t.type, sf);
  if (ts.isTypeLiteralNode(t)) {
    const members: Record<string, string> = {};
    for (const m of t.members) {
      if (ts.isPropertySignature(m) && m.type && ts.isIdentifier(m.name)) members[m.name.text] = nodeText(m.type, sf);
    }
    return members;
  }
  if (ts.isIntersectionTypeNode(t)) {
    const parts = t.types.map(p => objectAliasMembers(p, sf));
    return parts.every(p => p) ? Object.assign({}, ...parts) : null;
  }
  if (ts.isUnionTypeNode(t)) {
    const parts = t.types.map(p => objectAliasMembers(p, sf));
    if (!parts.every(p => p)) return null;
    const merged: Record<string, string> = {};
    for (const key of new Set(parts.flatMap(p => Object.keys(p!)))) {
      const texts = parts.flatMap(p => (p![key] !== undefined ? [p![key]!] : []));
      const literals = texts.map(x => x.split('|').map(s => s.trim()));
      if (literals.every(l => l.every(s => /^(["'])[^"']*\1$/.test(s)))) {
        merged[key] = [...new Set(literals.flat())].join(' | ');
      } else if (texts.every(x => x === texts[0])) {
        merged[key] = texts[0]!;
      }
    }
    return merged;
  }
  return null;
}

export function extractTypeAliases(source: string, filename: string): Record<string, TypeAlias> {
  const out: Record<string, TypeAlias> = {};
  try {
    const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    ts.forEachChild(sourceFile, (node) => {
      if (!ts.isTypeAliasDeclaration(node) || node.typeParameters) return;
      if (!node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return;
      const t = node.type;
      const isNumber = (e: ts.TypeNode): boolean =>
        e.kind === ts.SyntaxKind.NumberKeyword || (ts.isNamedTupleMember(e) && !e.questionToken && !e.dotDotDotToken && e.type.kind === ts.SyntaxKind.NumberKeyword);
      const values = stringLiteralUnion(t);
      if (ts.isTupleTypeNode(t) && t.elements.length === 3 && t.elements.every(isNumber)) {
        out[node.name.text] = { kind: 'tuple3' };
      } else if (values) {
        out[node.name.text] = { kind: 'enum', values };
      } else {
        const members = objectAliasMembers(t, sourceFile);
        if (members) out[node.name.text] = { kind: 'object', members };
      }
    });
  } catch {
    return {};
  }
  return out;
}

// ─── Public entry point ──────────────────────────────────────────────────────

/**
 * Extract props + events from a single component source file.
 * Returns null when nothing recognizable was found.
 *
 * `common`, when given, is merged into every class that `extends ViroBase`
 * (see extractNamedType's doc comment for why this needs special-casing
 * instead of just working through heritage resolution), and into a props
 * type that names ViroCommonProps, ViroObjectProps or ViroBaseProps. A
 * component's own prop wins over a same-named common one.
 */
export function extractApi(
  source: string,
  filename: string,
  common?: NamedApis,
): ExtractedApi | null {
  try {
    const basename = filename.replace(/\.(tsx|ts)$/i, '').split('/').pop() ?? filename;
    const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, /* setParentNodes */ true, ts.ScriptKind.TSX);

    const propsType = findPropsType(sourceFile, basename);
    const isViroBaseSubclass = common ? classExtendsIdentifier(sourceFile, 'ViroBase') : false;
    if (!propsType && !isViroBaseSubclass) return null;

    const api: ExtractedMembers = { props: [], events: [] };
    let propsTypeName: string | undefined;
    let open = false;
    const named = new Set<string>();

    if (propsType) {
      const split = splitPropsAndEvents(extractMembers(getMembers(propsType.node), sourceFile));
      api.props = split.props;
      api.events = split.events;
      propsTypeName = propsType.name;
      const refs = referencedTypeNames(propsType.node);
      open = refs.open;
      for (const n of refs.names) {
        if (n === 'ViroBaseProps') { named.add('ViroCommonProps'); named.add('ViroObjectProps'); }
        else if (n === 'ViroCommonProps' || n === 'ViroObjectProps') named.add(n);
        else if (n === 'ViewProps') mergeMembers(api, viewPropMembers());
        else open = true;
      }
    }

    if (isViroBaseSubclass) {
      named.add('ViroCommonProps');
      named.add('ViroObjectProps');
      propsTypeName = propsTypeName ? `${propsTypeName} & ViroBaseProps` : 'ViroBaseProps';
    }
    for (const n of named) {
      const members = common?.[n as keyof NamedApis];
      if (members) mergeMembers(api, members);
      else open = true;
    }

    const { props, events } = api;
    if (props.length === 0 && events.length === 0) return null;

    return {
      source_path: filename,
      props_type:  propsTypeName,
      props,
      events,
      ...(open ? { open: true } : {}),
    };
  } catch (e) {
    console.warn(`  ⚠ AST extraction failed for ${filename}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Every name a package entry file exports, types included, or null when it re-exports
 * with `export *`, whose names this cannot list.
 */
export function extractExportedNames(source: string, filename: string): string[] | null {
  const sf = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  const exported = (n: ts.Node) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (!st.exportClause) return null;
      if (ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) names.add(el.name.text);
      else names.add(st.exportClause.name.text);
    } else if (ts.isVariableStatement(st) && exported(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st)
        || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) && exported(st) && st.name) {
      names.add(st.name.text);
    }
  }
  return [...names].sort();
}
