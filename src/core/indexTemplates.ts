import { normalizeOpenSearchTypes, normalizePplTypeName, PplType } from './pplTypes';

export interface KnownField {
  types: string[];
  pplTypes?: PplType[];
  templates: string[];
  aliasOf?: string;
}

export interface IndexTemplate {
  name: string;
  patterns: string[];
  aliases: string[];
  fields: Map<string, KnownField>;
  priority?: number;
  composedOf?: string[];
}

export interface OsdDataViewField {
  name: string;
  type?: string;
  esTypes?: readonly string[];
  pplType?: PplType;
  scripted?: boolean;
}

export interface OsdDataView {
  id?: string;
  title: string;
  name?: string;
  aliases?: readonly string[];
  fields: readonly OsdDataViewField[];
}

export interface SchemaCatalogProvider {
  getTemplates(): readonly IndexTemplate[] | Promise<readonly IndexTemplate[]>;
}

export class StaticSchemaCatalogProvider implements SchemaCatalogProvider {
  constructor(private readonly templates: readonly IndexTemplate[]) {}

  public getTemplates(): readonly IndexTemplate[] {
    return this.templates;
  }
}

export type YamlDocumentParser = (text: string) => unknown[];

let customYamlParser: YamlDocumentParser | undefined;

export function registerYamlDocumentParser(parser: YamlDocumentParser | undefined): void {
  customYamlParser = parser;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote = '';
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);

    if (braceDepth === 0 && bracketDepth === 0 && input.startsWith(delimiter, i)) {
      parts.push(current.trim());
      current = '';
      i += delimiter.length - 1;
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

function stripInlineComment(raw: string): string {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseYamlScalar(raw: string): unknown {
  const text = stripInlineComment(raw);
  if (!text) return '';
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    const result: Record<string, unknown> = {};
    if (!inner) return result;
    for (const entry of splitTopLevel(inner, ',')) {
      const colonIdx = entry.indexOf(':');
      if (colonIdx < 0) continue;
      const key = String(parseYamlScalar(entry.slice(0, colonIdx)));
      const val = parseYamlScalar(entry.slice(colonIdx + 1));
      result[key] = val;
    }
    return result;
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((item) => parseYamlScalar(item));
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  return text;
}

interface YamlLine {
  indent: number;
  content: string;
}

function parseYamlBlock(lines: readonly YamlLine[], startIndex: number, minIndent: number): {
  value: unknown;
  nextIndex: number;
} {
  if (startIndex >= lines.length || lines[startIndex].indent < minIndent) {
    return { value: {}, nextIndex: startIndex };
  }

  const blockIndent = lines[startIndex].indent;
  if (lines[startIndex].content.startsWith('- ') || lines[startIndex].content === '-') {
    const items: unknown[] = [];
    let index = startIndex;
    while (index < lines.length && lines[index].indent === blockIndent &&
           (lines[index].content.startsWith('- ') || lines[index].content === '-')) {
      const rest = lines[index].content.slice(1).trim();
      index++;
      if (rest) {
        items.push(parseYamlScalar(rest));
      } else {
        const nested = parseYamlBlock(lines, index, blockIndent + 1);
        items.push(nested.value);
        index = nested.nextIndex;
      }
    }
    return { value: items, nextIndex: index };
  }

  const map: Record<string, unknown> = {};
  let index = startIndex;
  while (index < lines.length && lines[index].indent === blockIndent) {
    const content = lines[index].content;
    if (content.startsWith('- ') || content === '-') break;
    const colonIdx = content.indexOf(':');
    if (colonIdx < 0) {
      index++;
      continue;
    }
    const key = String(parseYamlScalar(content.slice(0, colonIdx)));
    const rest = stripInlineComment(content.slice(colonIdx + 1));
    index++;
    if (rest.length > 0) {
      map[key] = parseYamlScalar(rest);
    } else {
      const nested = parseYamlBlock(lines, index, blockIndent + 1);
      map[key] = nested.value;
      index = nested.nextIndex;
    }
  }
  return { value: map, nextIndex: index };
}

export function parseSimpleYamlDocuments(text: string): unknown[] {
  const rawDocs = text.split(/^---\s*$/m);
  const documents: unknown[] = [];
  for (const rawDoc of rawDocs) {
    const lines: YamlLine[] = [];
    let invalid = false;
    for (const rawLine of rawDoc.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed === '...') continue;
      if ((trimmed.split('[').length !== trimmed.split(']').length) ||
          (trimmed.split('{').length !== trimmed.split('}').length)) {
        invalid = true;
        break;
      }
      const indent = rawLine.search(/\S/);
      lines.push({ indent: Math.max(0, indent), content: trimmed });
    }
    if (invalid || lines.length === 0) continue;
    documents.push(parseYamlBlock(lines, 0, 0).value);
  }
  return documents;
}

export function flattenMappingProperties(
  properties: unknown,
  prefix: string,
  name: string,
  fields: Map<string, KnownField>,
  aliases: Map<string, string> = new Map()
): void {
  for (const [key, value] of Object.entries(object(properties))) {
    const mapping = object(value);
    const path = prefix ? `${prefix}.${key}` : key;
    const hasProperties = mapping.properties !== undefined;
    const mappingType = typeof mapping.type === 'string' ? mapping.type : hasProperties ? 'object' : undefined;
    if (mappingType === 'alias' && typeof mapping.path === 'string') {
      aliases.set(path, mapping.path);
    } else if (mappingType) {
      fields.set(path, {
        types: [mappingType],
        pplTypes: normalizeOpenSearchTypes([mappingType]),
        templates: [name],
      });
    }
    flattenMappingProperties(mapping.properties, path, name, fields, aliases);
    flattenMappingProperties(mapping.fields, path, name, fields, aliases);
  }

  if (prefix === '') {
    for (const [aliasPath, targetPath] of aliases) {
      const target = fields.get(targetPath);
      if (target) {
        fields.set(aliasPath, {
          types: [...target.types],
          pplTypes: target.pplTypes ? [...target.pplTypes] : undefined,
          templates: [...target.templates],
          aliasOf: targetPath,
        });
      }
    }
  }
}

export function parseIndexTemplateDocuments(
  documents: readonly unknown[],
  source: string = '<memory>'
): IndexTemplate[] {
  const templates: IndexTemplate[] = [];
  for (const doc of documents) {
    const root = object(doc);
    const isCrd = root.kind === 'OpensearchIndexTemplate';
    const hasDirectPatterns = Array.isArray(root.index_patterns) || Array.isArray(root.indexPatterns);
    if (!isCrd && !hasDirectPatterns) continue;
    const spec = isCrd ? object(root.spec) : root;
    const template = object(spec.template ?? root.template);
    const rawPatterns = Array.isArray(spec.indexPatterns)
      ? spec.indexPatterns
      : Array.isArray(spec.index_patterns)
        ? spec.index_patterns
        : [];
    const patterns = rawPatterns.filter((pattern): pattern is string => typeof pattern === 'string');
    if (!patterns.length) continue;
    const name = String(object(root.metadata).name || root.name || source);
    const aliases = Object.keys(object(template.aliases));
    const settings = object(template.settings);
    const nestedIsm = object(object(settings.plugins).index_state_management);
    const dottedIsm = object(settings['plugins.index_state_management']);
    const rollover = nestedIsm.rollover_alias ?? dottedIsm.rollover_alias;
    if (typeof rollover === 'string') aliases.push(rollover);
    const composedOf = Array.isArray(spec.composedOf)
      ? spec.composedOf.filter((c): c is string => typeof c === 'string')
      : undefined;
    const priority = typeof spec.priority === 'number' ? spec.priority : undefined;
    const fields = new Map<string, KnownField>();
    flattenMappingProperties(object(template.mappings).properties, '', name, fields);
    templates.push({
      name,
      patterns,
      aliases: [...new Set(aliases)],
      fields,
      ...(priority !== undefined ? { priority } : {}),
      ...(composedOf ? { composedOf } : {}),
    });
  }
  return templates;
}

export function parseIndexTemplates(text: string, source: string): IndexTemplate[] {
  const parser = customYamlParser ?? parseSimpleYamlDocuments;
  return parseIndexTemplateDocuments(parser(text), source);
}

export function parseOpenSearchIndexTemplates(response: unknown): IndexTemplate[] {
  const responseTemplates = object(response).index_templates;
  const indexTemplates = Array.isArray(responseTemplates) ? responseTemplates : [];
  const templates: IndexTemplate[] = [];

  for (const entry of indexTemplates) {
    const item = object(entry);
    const name = typeof item.name === 'string' ? item.name : '';
    const definition = object(item.index_template);
    const patterns = Array.isArray(definition.index_patterns)
      ? definition.index_patterns.filter((pattern): pattern is string => typeof pattern === 'string')
      : [];
    if (!name || !patterns.length) continue;

    const template = object(definition.template);
    const aliases = Object.keys(object(template.aliases));
    const settings = object(template.settings);
    const nestedIsm = object(object(settings.plugins).index_state_management);
    const dottedIsm = object(settings['plugins.index_state_management']);
    const rollover = nestedIsm.rollover_alias ?? dottedIsm.rollover_alias;
    if (typeof rollover === 'string') aliases.push(rollover);

    const composedOf = Array.isArray(definition.composed_of)
      ? definition.composed_of.filter((c): c is string => typeof c === 'string')
      : undefined;
    const priority = typeof definition.priority === 'number' ? definition.priority : undefined;
    const fields = new Map<string, KnownField>();
    flattenMappingProperties(object(template.mappings).properties, '', name, fields);
    templates.push({
      name,
      patterns,
      aliases: [...new Set(aliases)],
      fields,
      ...(priority !== undefined ? { priority } : {}),
      ...(composedOf ? { composedOf } : {}),
    });
  }

  return templates;
}

export function parseOpenSearchIndexMappings(response: unknown, selector: string): IndexTemplate[] {
  const indexes = object(response);
  const templates: IndexTemplate[] = [];
  for (const [index, value] of Object.entries(indexes)) {
    const mappings = object(object(value).mappings);
    const name = `mapping:${selector}:${index}`;
    const fields = new Map<string, KnownField>();
    flattenMappingProperties(mappings.properties, '', index, fields);
    templates.push({
      name,
      patterns: [index],
      aliases: [selector],
      fields,
    });
  }
  return templates;
}

export function fromOsdDataView(dataView: OsdDataView): IndexTemplate {
  const name = dataView.name || dataView.id || dataView.title;
  const patterns = dataView.title
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const fields = new Map<string, KnownField>();

  for (const field of dataView.fields) {
    if (!field.name || field.name.startsWith('_')) continue;
    const rawTypes = field.esTypes && field.esTypes.length > 0
      ? [...field.esTypes]
      : field.type
        ? [field.type]
        : [];
    const normalizedPplTypes = field.pplType
      ? [field.pplType]
      : normalizeOpenSearchTypes(rawTypes);
    const fallbackPplType = normalizedPplTypes.length === 0 && field.type
      ? normalizePplTypeName(field.type)
      : undefined;
    const pplTypes = fallbackPplType ? [fallbackPplType] : normalizedPplTypes;
    fields.set(field.name, {
      types: rawTypes,
      pplTypes,
      templates: [name],
    });
  }

  return {
    name,
    patterns,
    aliases: dataView.aliases ? [...dataView.aliases] : [],
    fields,
  };
}

function patternsOverlap(left: string, right: string): boolean {
  const seen = new Set<string>();
  const pending: Array<[number, number]> = [[0, 0]];
  const alphabet = new Set([...left, ...right].filter((char) => char !== '*' && char !== '?'));
  alphabet.add('\0');
  while (pending.length) {
    const [leftIndex, rightIndex] = pending.pop()!;
    const state = `${leftIndex}:${rightIndex}`;
    if (seen.has(state)) continue;
    seen.add(state);
    if (leftIndex === left.length && rightIndex === right.length) return true;
    if (left[leftIndex] === '*') pending.push([leftIndex + 1, rightIndex]);
    if (right[rightIndex] === '*') pending.push([leftIndex, rightIndex + 1]);
    if (leftIndex === left.length || rightIndex === right.length) continue;
    for (const char of alphabet) {
      const accepts = (token: string): boolean => token === '*' || token === '?' || token === char;
      if (accepts(left[leftIndex]) && accepts(right[rightIndex])) {
        pending.push([
          leftIndex + (left[leftIndex] === '*' ? 0 : 1),
          rightIndex + (right[rightIndex] === '*' ? 0 : 1),
        ]);
      }
    }
  }
  return false;
}

function matchesIndexPattern(index: string, pattern: string): boolean {
  const expression = pattern.split('').map((character) => {
    if (character === '*') return '.*';
    if (character === '?') return '.';
    return character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${expression}$`).test(index);
}

export function isSourceIncluded(source: string, includedIndexes: readonly string[] = []): boolean {
  const patterns = includedIndexes.map((index) => index.trim()).filter(Boolean);
  if (patterns.length === 0) return true;
  if (/[*?]/.test(source)) return patterns.includes(source);
  return patterns.some((pattern) => matchesIndexPattern(source, pattern));
}

export function resolveSource(
  templates: readonly IndexTemplate[],
  source: string,
  includedIndexes: readonly string[] = []
): Map<string, KnownField> {
  const fields = new Map<string, KnownField>();
  if (!isSourceIncluded(source, includedIndexes)) return fields;
  for (const template of templates) {
    if (!template.aliases.includes(source) && !template.patterns.some((pattern) =>
      patternsOverlap(source, pattern)
    )) continue;
    for (const [path, field] of template.fields) {
      const existing = fields.get(path);
      const existingPplTypes = existing?.pplTypes ?? normalizeOpenSearchTypes(existing?.types || []);
      const fieldPplTypes = field.pplTypes ?? normalizeOpenSearchTypes(field.types);
      fields.set(path, {
        types: [...new Set([...(existing?.types || []), ...field.types])],
        pplTypes: [...new Set([...existingPplTypes, ...fieldPplTypes])],
        templates: [...new Set([...(existing?.templates || []), ...field.templates])],
        ...(field.aliasOf || existing?.aliasOf ? { aliasOf: field.aliasOf ?? existing?.aliasOf } : {}),
      });
    }
  }
  return fields;
}
