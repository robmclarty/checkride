/**
 * A rule's schema, compiled: the draft its `$schema` names, the sibling
 * files its `$ref`s reach, and the validator `ajv` builds from them.
 *
 * - **Draft.** 2020-12 or draft-07 by the schema's `$schema`, 2020-12 when it
 *   names none. Any other draft is a refusal.
 * - **`format`.** The keyword is never asserted.
 * - **`$ref`.** A reference within the file works, by pointer or to an `$id`
 *   the file itself declares, and so does one to another file by relative
 *   path, which is read from beside the file that names it. A reference to
 *   the draft's own meta-schema, which `ajv` carries, works too. A reference
 *   to any other URL is a finding on the schema file, because a check makes
 *   no network call. References are read only where a schema can sit, so a
 *   `$ref` inside an `enum`, a `default`, an `examples` entry or an
 *   annotation is data.
 * - **A schema that can't be used** (unreadable, not JSON, not a valid
 *   schema, a reference nothing resolves) is a refusal naming it. So is a
 *   reference to a file outside the repository, which is never read. A file
 *   that isn't JSON is named with where it stops parsing and nothing of what
 *   it holds: the parser's own message quotes the text.
 *
 * Nothing here reads the network, and nothing reads a file but through the
 * `read` it is handed, which holds the containment rule (`../contain.ts`).
 */

import { dirname, resolve } from 'node:path';

import { errorMessage } from '../errors.js';
import { isRecord } from '../json.js';
import type { AjvConstructor, AjvInstance, AjvLibrary, AjvValidate } from './library-types.js';

/** A schema as a rule names it: `label`, the rule's own word for it; its text; and `path`, where it sits on disk, `null` for a bundled one. */
export type SchemaSource = { label: string; text: string; path: string | null };

/** What reading a file came to: its text; `outside`, for one whose real path is outside the repository, which is never opened; or `missing`. */
export type SchemaRead = { text: string } | 'outside' | 'missing';

/** A `$ref` to a URL: the schema file that holds it, as its finding names it, the JSON pointer to it, and the URL. */
export type RemoteRef = { file: string; pointer: string; ref: string };

/**
 * What a rule's schema compiled to: a validator; the URLs its `$ref`s name,
 * each a finding; or the refusal the check fails with.
 */
export type Compiled = { kind: 'ready'; validate: AjvValidate } | { kind: 'remote'; refs: RemoteRef[] } | { kind: 'refused'; refusal: string };

/** What a compile reads beside the schema: `ajv`, a file's text by the containment rule, and how a finding names a file. */
export type CompileContext = {
  ajv: AjvLibrary;
  read: (path: string) => SchemaRead;
  nameOf: (path: string) => string;
};

/** How `ajv` is set up: every error of a value, `format` unasserted, and no keyword refused for being unknown. */
const AJV_OPTIONS = { allErrors: true, strict: false, validateFormats: false };

/** The base a schema file with no `$id` resolves its references against: a URL no network holds. */
const LOCAL_BASE = 'checkride:///';

/**
 * Keywords whose value is one schema, or a list of them (`items` is either,
 * by draft). Every other keyword's value is data or an annotation, never
 * walked: an `enum`, a `const`, a `default`, an `examples` entry, a
 * `required` list, an `x-` extension.
 */
const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'additionalItems',
  'additionalProperties',
  'allOf',
  'anyOf',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'oneOf',
  'prefixItems',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
]);

/**
 * Keywords whose value maps names to schemas, so a name there is never a
 * keyword. Draft-07's `dependencies` maps a name to a schema or to a list of
 * property names, and a list is passed over as any non-schema is.
 */
const MAP_KEYWORDS: ReadonlySet<string> = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']);

/** A refusal's whole text: one line, `checkride:` first. */
function refusedWith(reason: string): Compiled {
  return { kind: 'refused', refusal: `checkride: ${reason}.\n` };
}

/** The constructor for the draft `schema` declares, or `null` for a draft the slot doesn't read. */
function draftOf(schema: Record<string, unknown>, ajv: AjvLibrary): AjvConstructor | null {
  const declared = schema['$schema'];
  if (declared === undefined) return ajv.draft2020;
  if (typeof declared !== 'string') return null;
  if (declared.includes('draft-07')) return ajv.draft07;
  return declared.includes('2020-12') ? ajv.draft2020 : null;
}

/** What a walk of one schema file found: each `$ref` with its JSON pointer, and each `$id`. */
type Walked = { refs: { ref: string; pointer: string }[]; ids: string[] };

/** One JSON pointer segment, escaped. */
function escaped(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** Record the `$ref` and `$id` a schema object holds. */
function note(node: Record<string, unknown>, pointer: string, into: Walked): void {
  const ref = node['$ref'];
  if (typeof ref === 'string') into.refs.push({ ref, pointer: `${pointer}/$ref` });
  const id = node['$id'];
  if (typeof id === 'string') into.ids.push(id);
}

/** Walk what sits at a schema keyword: one schema, or each of a list of them. */
function walkEach(value: unknown, pointer: string, into: Walked): void {
  if (Array.isArray(value)) value.forEach((item, at) => walk(item, `${pointer}/${at}`, into));
  else walk(value, pointer, into);
}

/** Walk a schema, recording its references, through the keywords that hold schemas and no others. A boolean schema holds none. */
function walk(node: unknown, pointer: string, into: Walked): void {
  if (!isRecord(node)) return;
  note(node, pointer, into);
  for (const [key, value] of Object.entries(node)) {
    const at = `${pointer}/${escaped(key)}`;
    if (SCHEMA_KEYWORDS.has(key)) walkEach(value, at, into);
    else if (MAP_KEYWORDS.has(key) && isRecord(value)) {
      for (const [name, schema] of Object.entries(value)) walk(schema, `${at}/${escaped(name)}`, into);
    }
  }
}

/** A reference's file half, the part before any `#`. */
function fileHalf(ref: string): string {
  const hash = ref.indexOf('#');
  return hash === -1 ? ref : ref.slice(0, hash);
}

/** True for a reference that names a URL, any scheme. */
function isUrl(ref: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(ref);
}

/** `ref` resolved against `base`, or `null` for one that resolves to no URL. */
function resolved(ref: string, base: string): string | null {
  try {
    return new URL(ref, base).href;
  } catch {
    return null;
  }
}

/** One schema file being registered: its key in `ajv`, its path on disk (`null` for a bundled one), and the name its errors carry. */
type Unit = { key: string; path: string | null; label: string };

/**
 * What a compile gathers as it follows references: the instance; `known`, the
 * file at each URL it met one at; `files`, each file's schema by its path, as
 * `ajv` is handed it; `aliases`, each file reached by a URL after its first;
 * and `remote`, each `$ref` to a URL.
 */
type Gathering = {
  instance: AjvInstance;
  context: CompileContext;
  known: Map<string, Unit>;
  files: Map<string | null, Record<string, unknown>>;
  aliases: Unit[];
  remote: RemoteRef[];
};

/** A failure to register a schema, as the refusal's reason. */
type Refusal = string;

/** The 1-based line and column `offset` sits at in `text`. */
function placeAt(text: string, offset: number): string {
  const before = text.slice(0, offset).split('\n');
  return ` (line ${before.length}, column ${(before.at(-1) ?? '').length + 1})`;
}

/**
 * Where `JSON.parse` stopped in `text`, from the position its error names, or
 * `''` when it names none. Only the place is kept: the message itself quotes
 * what it read, and a schema file's text is not a refusal's to repeat.
 */
function stoppedAt(error: unknown, text: string): string {
  const message = error instanceof Error ? error.message : '';
  const named = /\(line (\d+) column (\d+)\)/.exec(message);
  if (named !== null) return ` (line ${named[1] ?? ''}, column ${named[2] ?? ''})`;
  const position = /position (\d+)/.exec(message)?.[1];
  return position === undefined ? '' : placeAt(text, Number(position));
}

/** The schema `text` holds, or why it holds none. */
function schemaIn(text: string, label: string): Record<string, unknown> | Refusal {
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch (error) {
    return `the schema \`${label}\` is not valid JSON${stoppedAt(error, text)}`;
  }
  return isRecord(schema) ? schema : `the schema \`${label}\` is not a JSON Schema: it must be an object`;
}

/** True when `instance` already holds a schema under `key`, as it holds its draft's meta-schemas. */
function holds(instance: AjvInstance, key: string): boolean {
  try {
    return instance.getSchema(key) !== undefined;
  } catch {
    return false;
  }
}

/** The file a relative reference names, beside the schema at `from`, or `null` for one whose percent-encoding is malformed. */
function siblingPath(from: string, half: string): string | null {
  try {
    return resolve(dirname(from), decodeURIComponent(half));
  } catch {
    return null;
  }
}

/** Note `unit`'s file as the one at `url`, or say which other file is, as a copy that kept its `$id` can be. */
function claim(url: string, unit: Unit, into: Gathering): Refusal | null {
  const holder = into.known.get(url);
  if (holder !== undefined && holder.path !== unit.path) {
    const place = url.startsWith(LOCAL_BASE) ? url.slice(LOCAL_BASE.length) : url;
    return `the schemas \`${holder.label}\` and \`${unit.label}\` are both \`${place}\`: give each an \`$id\` of its own`;
  }
  into.known.set(url, unit);
  return null;
}

/** {@link claim} each URL `ajv` finds `unit`'s file at: its key, and its `$id`, once that is a whole URL. */
function claimBoth({ $id }: Record<string, unknown>, unit: Unit, into: Gathering): Refusal | null {
  return claim(unit.key, unit, into) ?? (typeof $id === 'string' && isUrl($id) ? claim(fileHalf($id), unit, into) : null);
}

/** The schema at `path`, the file `unit` refers to as `ref`, or why it can't be read. */
function siblingSchema(ref: string, path: string, unit: Unit, { read, nameOf }: CompileContext): Record<string, unknown> | Refusal {
  const found = read(path);
  if (found === 'outside') return `the schema \`${unit.label}\` refers to \`${ref}\`, which resolves outside the repository: a schema is read only from inside it`;
  if (found === 'missing') return `the schema \`${unit.label}\` refers to \`${ref}\`, and ${nameOf(path)} can't be read`;
  return schemaIn(found.text, nameOf(path));
}

/**
 * Read and register the sibling file a relative reference of `unit` names,
 * under `key`, the key `ajv` will look it up by. A file read already, such as
 * one that refers back to this one, takes the key as another of its own.
 */
function followSibling(ref: string, key: string | null, unit: Unit, into: Gathering): Refusal | null {
  if (key === null || unit.path === null) return `the schema \`${unit.label}\` refers to \`${ref}\`, which names no file beside it`;
  const path = siblingPath(unit.path, fileHalf(ref));
  if (path === null) return `the schema \`${unit.label}\` refers to \`${ref}\`, which is no path: its percent-encoding is malformed`;
  if (into.known.get(key)?.path === path) return null;
  const sibling: Unit = { key, path, label: into.context.nameOf(path) };
  if (into.files.has(path)) {
    into.aliases.push(sibling);
    return claim(key, sibling, into);
  }
  const schema = siblingSchema(ref, path, unit, into.context);
  return typeof schema === 'string' ? schema : register(schema, sibling, into);
}

/**
 * Where a `$ref` leads from a file whose references resolve against `base`:
 * `within` the file, by pointer or to one of the `$id`s it declares (`ids`,
 * each resolved), whether the reference is a URL or relative; to a `url`; or
 * to the file it names `beside` this one.
 */
function leadsTo(ref: string, base: string, ids: readonly string[]): 'within' | 'url' | 'beside' {
  const half = fileHalf(ref);
  if (half === '' || ids.includes(resolved(half, base) ?? '')) return 'within';
  return isUrl(half) ? 'url' : 'beside';
}

/** Follow one `$ref` of the file `unit`, by where it {@link leadsTo}: a URL is gathered, and a relative path is the sibling file it names. */
function follow(ref: { ref: string; pointer: string }, unit: Unit, base: string, ids: readonly string[], into: Gathering): Refusal | null {
  const where = leadsTo(ref.ref, base, ids);
  if (where === 'beside') return followSibling(ref.ref, resolved(fileHalf(ref.ref), base), unit, into);
  if (where === 'url') into.remote.push({ file: unit.path === null ? unit.label : into.context.nameOf(unit.path), pointer: ref.pointer, ref: ref.ref });
  return null;
}

/** `schema` with an `$id` relative to its file made `base`, the whole URL. */
function withWholeId(schema: Record<string, unknown>, base: string): Record<string, unknown> {
  const own = schema['$id'];
  return typeof own !== 'string' || isUrl(own) || own.startsWith('#') ? schema : { ...schema, $id: base };
}

/** Hand `ajv` a gathered file's schema under the unit's key, or say why it won't take it. */
function added({ instance, files }: Gathering, { key, path, label }: Unit): Refusal | null {
  try {
    instance.addSchema(files.get(path), key);
    return null;
  } catch (error) {
    return `the schema \`${label}\` is not a valid schema: ${errorMessage(error)}`;
  }
}

/**
 * Register `schema` under `unit.key`, and every sibling file its references
 * reach, each file once. Where it refers to one, `ajv` is handed its `$id`
 * whole: it resolves a file's references against the `$id` as written, and
 * would look for a sibling under a name no file is registered by. Any other
 * file keeps its `$id`, since a copy's can still be the name of the first.
 */
function register(schema: Record<string, unknown>, unit: Unit, into: Gathering): Refusal | null {
  const walked: Walked = { refs: [], ids: [] };
  walk(schema, '', walked);
  const own = schema['$id'];
  const base = typeof own === 'string' ? (resolved(own, unit.key) ?? unit.key) : unit.key;
  const ids = [base, ...walked.ids.flatMap((id) => resolved(id, base) ?? [])].map(fileHalf);
  const whole = walked.refs.some(({ ref }) => leadsTo(ref, base, ids) === 'beside') ? withWholeId(schema, base) : schema;
  into.files.set(unit.path, whole);
  const clash = claimBoth(whole, unit, into);
  if (clash !== null) return clash;
  for (const ref of walked.refs) {
    const refusal = follow(ref, unit, base, ids, into);
    if (refusal !== null) return refusal;
  }
  return added(into, unit);
}

/** Have `ajv` find each file by the other URLs it was reached by, too: handed the one schema object again, it keeps the one schema. */
function addAliases(into: Gathering): Refusal | null {
  for (const unit of into.aliases) {
    const refusal = added(into, unit);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The validator `ajv` builds for the schema registered under `key`, or why it can't. */
function validatorOf(instance: AjvInstance, key: string, label: string): AjvValidate | Refusal {
  try {
    return instance.getSchema(key) ?? `the schema \`${label}\` is not a valid schema`;
  } catch (error) {
    return `the schema \`${label}\` is not a valid schema: ${errorMessage(error)}`;
  }
}

/** Compile `source`, following its references to the sibling files they name. */
export function compileSchema(source: SchemaSource, context: CompileContext): Compiled {
  const root = schemaIn(source.text, source.label);
  if (typeof root === 'string') return refusedWith(root);
  const draft = draftOf(root, context.ajv);
  if (draft === null) {
    return refusedWith(`the schema \`${source.label}\` declares $schema ${JSON.stringify(root['$schema'])}, and the schema slot reads draft 2020-12 and draft-07`);
  }
  const key = resolved(source.path === null ? source.label.replaceAll(':', '/') : context.nameOf(source.path), LOCAL_BASE) ?? LOCAL_BASE;
  const into: Gathering = { instance: new draft(AJV_OPTIONS), context, known: new Map(), files: new Map(), aliases: [], remote: [] };
  const refusal = register(root, { key, path: source.path, label: source.label }, into) ?? addAliases(into);
  if (refusal !== null) return refusedWith(refusal);
  // A URL `ajv` holds needs no network: a file's own `$id`, or its draft's meta-schema.
  const remote = into.remote.filter(({ ref }) => !into.known.has(fileHalf(ref)) && !holds(into.instance, fileHalf(ref)));
  if (remote.length > 0) return { kind: 'remote', refs: remote };
  const validate = validatorOf(into.instance, key, source.label);
  return typeof validate === 'string' ? refusedWith(validate) : { kind: 'ready', validate };
}
