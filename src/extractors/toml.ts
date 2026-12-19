import { minimatch } from 'minimatch';
import * as toml from 'smol-toml';
import { ExtractedQuery, SourceCoordinateMap, StructuredExtractor } from '../types';
import { CharacterSpan, SegmentSourceMap, UnmappableSourceMap } from './sourcemap';

interface DecodedTomlString {
  value: string;
  sourceMap: SourceCoordinateMap;
  nextOffset: number;
}

function decodeTomlBasicEscapes(
  documentText: string,
  contentStart: number,
  contentEnd: number,
  multiline: boolean
): { value: string; charSpans: CharacterSpan[] } | undefined {
  let cursor = contentStart;
  if (multiline) {
    if (documentText[cursor] === '\r' && documentText[cursor + 1] === '\n') cursor += 2;
    else if (documentText[cursor] === '\n') cursor += 1;
  }

  let value = '';
  const charSpans: CharacterSpan[] = [];

  while (cursor < contentEnd) {
    const ch = documentText[cursor];
    if (ch === '\\' && cursor + 1 < contentEnd) {
      const next = documentText[cursor + 1];
      if (multiline && (next === '\n' || next === '\r' || next === ' ' || next === '\t')) {
        let trimCursor = cursor + 1;
        while (trimCursor < contentEnd && (documentText[trimCursor] === ' ' || documentText[trimCursor] === '\t')) {
          trimCursor++;
        }
        if (documentText[trimCursor] === '\n' || documentText[trimCursor] === '\r') {
          while (trimCursor < contentEnd &&
                 (documentText[trimCursor] === ' ' || documentText[trimCursor] === '\t' ||
                  documentText[trimCursor] === '\n' || documentText[trimCursor] === '\r')) {
            trimCursor++;
          }
          cursor = trimCursor;
          continue;
        }
      }
      if (next === 'u' && cursor + 6 <= contentEnd) {
        const codePoint = parseInt(documentText.slice(cursor + 2, cursor + 6), 16);
        const decoded = String.fromCodePoint(codePoint);
        for (let i = 0; i < decoded.length; i++) {
          charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 6, isEscaped: true });
        }
        value += decoded;
        cursor += 6;
        continue;
      }
      if (next === 'U' && cursor + 10 <= contentEnd) {
        const codePoint = parseInt(documentText.slice(cursor + 2, cursor + 10), 16);
        const decoded = String.fromCodePoint(codePoint);
        for (let i = 0; i < decoded.length; i++) {
          charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 10, isEscaped: true });
        }
        value += decoded;
        cursor += 10;
        continue;
      }
      const escapeTable: Record<string, string> = {
        b: '\b',
        t: '\t',
        n: '\n',
        f: '\f',
        r: '\r',
        '"': '"',
        '\\': '\\',
      };
      const mapped = escapeTable[next] ?? next;
      value += mapped;
      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 2, isEscaped: true });
      cursor += 2;
      continue;
    }

    if (ch === '\r' && documentText[cursor + 1] === '\n') {
      value += '\n';
      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 2 });
      cursor += 2;
      continue;
    }

    value += ch;
    charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 1 });
    cursor++;
  }

  return { value, charSpans };
}

function decodeTomlLiteral(
  documentText: string,
  contentStart: number,
  contentEnd: number,
  multiline: boolean
): { value: string; charSpans: CharacterSpan[] } {
  let cursor = contentStart;
  if (multiline) {
    if (documentText[cursor] === '\r' && documentText[cursor + 1] === '\n') cursor += 2;
    else if (documentText[cursor] === '\n') cursor += 1;
  }

  let value = '';
  const charSpans: CharacterSpan[] = [];
  while (cursor < contentEnd) {
    if (documentText[cursor] === '\r' && documentText[cursor + 1] === '\n') {
      value += '\n';
      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 2 });
      cursor += 2;
      continue;
    }
    value += documentText[cursor];
    charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 1 });
    cursor++;
  }
  return { value, charSpans };
}

function readTomlStringAt(documentText: string, offset: number): DecodedTomlString | undefined {
  if (documentText.startsWith('"""', offset)) {
    const contentStart = offset + 3;
    let cursor = contentStart;
    while (cursor < documentText.length) {
      if (documentText[cursor] === '\\') {
        cursor += 2;
        continue;
      }
      if (documentText.startsWith('"""', cursor)) {
        // Handle up to 2 extra quotes inside multiline basic string before closing """
        let quoteRun = 0;
        while (documentText[cursor + quoteRun] === '"') quoteRun++;
        const contentEnd = cursor + (quoteRun - 3);
        const decoded = decodeTomlBasicEscapes(documentText, contentStart, contentEnd, true);
        if (!decoded) return undefined;
        return {
          value: decoded.value,
          sourceMap: new SegmentSourceMap(documentText, decoded.value, decoded.charSpans, 'block'),
          nextOffset: contentEnd + 3,
        };
      }
      cursor++;
    }
    return undefined;
  }

  if (documentText.startsWith("'''", offset)) {
    const contentStart = offset + 3;
    const closeIdx = documentText.indexOf("'''", contentStart);
    if (closeIdx < 0) return undefined;
    let quoteRun = 0;
    while (documentText[closeIdx + quoteRun] === "'") quoteRun++;
    const contentEnd = closeIdx + (quoteRun - 3);
    const decoded = decodeTomlLiteral(documentText, contentStart, contentEnd, true);
    return {
      value: decoded.value,
      sourceMap: new SegmentSourceMap(documentText, decoded.value, decoded.charSpans, 'block'),
      nextOffset: contentEnd + 3,
    };
  }

  if (documentText[offset] === '"') {
    const contentStart = offset + 1;
    let cursor = contentStart;
    while (cursor < documentText.length && documentText[cursor] !== '\n') {
      if (documentText[cursor] === '\\') {
        cursor += 2;
        continue;
      }
      if (documentText[cursor] === '"') {
        const decoded = decodeTomlBasicEscapes(documentText, contentStart, cursor, false);
        if (!decoded) return undefined;
        return {
          value: decoded.value,
          sourceMap: new SegmentSourceMap(documentText, decoded.value, decoded.charSpans, 'double'),
          nextOffset: cursor + 1,
        };
      }
      cursor++;
    }
    return undefined;
  }

  if (documentText[offset] === "'") {
    const contentStart = offset + 1;
    const closeIdx = documentText.indexOf("'", contentStart);
    if (closeIdx < 0) return undefined;
    const decoded = decodeTomlLiteral(documentText, contentStart, closeIdx, false);
    return {
      value: decoded.value,
      sourceMap: new SegmentSourceMap(documentText, decoded.value, decoded.charSpans, 'single-toml'),
      nextOffset: closeIdx + 1,
    };
  }

  return undefined;
}

function skipTomlWhitespaceAndComments(text: string, offset: number, allowNewlines: boolean): number {
  let cursor = offset;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === ' ' || ch === '\t' || (allowNewlines && (ch === '\n' || ch === '\r'))) {
      cursor++;
      continue;
    }
    if (ch === '#') {
      while (cursor < text.length && text[cursor] !== '\n') cursor++;
      continue;
    }
    break;
  }
  return cursor;
}

function parseDottedKey(text: string, offset: number): { parts: string[]; nextOffset: number } | undefined {
  const parts: string[] = [];
  let cursor = skipTomlWhitespaceAndComments(text, offset, false);

  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '"' || ch === "'") {
      const str = readTomlStringAt(text, cursor);
      if (!str) return undefined;
      parts.push(str.value);
      cursor = str.nextOffset;
    } else if (/[A-Za-z0-9_-]/.test(ch)) {
      const start = cursor;
      while (cursor < text.length && /[A-Za-z0-9_-]/.test(text[cursor])) cursor++;
      parts.push(text.slice(start, cursor));
    } else {
      break;
    }

    cursor = skipTomlWhitespaceAndComments(text, cursor, false);
    if (text[cursor] === '.') {
      cursor = skipTomlWhitespaceAndComments(text, cursor + 1, false);
      continue;
    }
    break;
  }

  return parts.length > 0 ? { parts, nextOffset: cursor } : undefined;
}

export class TomlExtractor implements StructuredExtractor {
  public format: 'toml' = 'toml';

  public extract(
    documentText: string,
    keyPatterns: string[] = [],
    heuristic: boolean = true
  ): ExtractedQuery[] {
    const results: ExtractedQuery[] = [];
    if (!documentText.trim()) {
      return results;
    }

    try {
      toml.parse(documentText);
    } catch {
      return results;
    }

    const matchesPattern = (path: string, unindexedPath?: string): boolean => {
      if (keyPatterns.length === 0) return false;
      return keyPatterns.some((pattern) =>
        minimatch(path, pattern, { dot: true, matchBase: true }) ||
        (unindexedPath !== undefined && minimatch(unindexedPath, pattern, { dot: true, matchBase: true }))
      );
    };

    const isPplHeuristic = (val: string): boolean => {
      return /^\s*(source|search)\s*=/i.test(val);
    };

    const recordString = (
      decoded: DecodedTomlString,
      keyPath: string,
      unindexedPath: string
    ): void => {
      const matchedByKey = matchesPattern(keyPath, unindexedPath);
      const matchedByHeuristic = heuristic && isPplHeuristic(decoded.value);
      if (matchedByKey || matchedByHeuristic) {
        results.push({
          rawText: decoded.value,
          keyPath,
          hostFormat: 'toml',
          sourceMap: decoded.sourceMap ?? new UnmappableSourceMap(),
        });
      }
    };

    const parseValue = (
      offset: number,
      keyPath: string,
      unindexedPath: string
    ): number => {
      const cursor = skipTomlWhitespaceAndComments(documentText, offset, false);
      if (cursor >= documentText.length) return cursor;
      const ch = documentText[cursor];

      if (ch === '"' || ch === "'") {
        const str = readTomlStringAt(documentText, cursor);
        if (str) {
          recordString(str, keyPath, unindexedPath);
          return str.nextOffset;
        }
      }

      if (ch === '{') {
        return parseInlineTable(cursor + 1, keyPath, unindexedPath);
      }

      if (ch === '[') {
        return parseArrayValue(cursor + 1, keyPath, unindexedPath);
      }

      // Primitive number/boolean/date: advance to comma, closing brace/bracket, comment, or newline
      let end = cursor;
      while (end < documentText.length && !/[,}\]\r\n#]/.test(documentText[end])) {
        end++;
      }
      return end;
    };

    const parseInlineTable = (
      offset: number,
      prefixPath: string,
      unindexedPrefix: string
    ): number => {
      let cursor = skipTomlWhitespaceAndComments(documentText, offset, true);
      while (cursor < documentText.length && documentText[cursor] !== '}') {
        const keyResult = parseDottedKey(documentText, cursor);
        if (!keyResult) {
          cursor++;
          continue;
        }
        cursor = skipTomlWhitespaceAndComments(documentText, keyResult.nextOffset, false);
        if (documentText[cursor] !== '=') {
          cursor++;
          continue;
        }
        const suffix = keyResult.parts.join('.');
        const fullPath = prefixPath ? `${prefixPath}.${suffix}` : suffix;
        const fullUnindexed = unindexedPrefix ? `${unindexedPrefix}.${suffix}` : suffix;
        cursor = parseValue(cursor + 1, fullPath, fullUnindexed);
        cursor = skipTomlWhitespaceAndComments(documentText, cursor, true);
        if (documentText[cursor] === ',') {
          cursor = skipTomlWhitespaceAndComments(documentText, cursor + 1, true);
        }
      }
      return cursor < documentText.length && documentText[cursor] === '}' ? cursor + 1 : cursor;
    };

    const parseArrayValue = (
      offset: number,
      prefixPath: string,
      unindexedPrefix: string
    ): number => {
      let cursor = skipTomlWhitespaceAndComments(documentText, offset, true);
      let index = 0;
      while (cursor < documentText.length && documentText[cursor] !== ']') {
        const itemPath = prefixPath ? `${prefixPath}.${index}` : `${index}`;
        const itemUnindexed = unindexedPrefix ? `${unindexedPrefix}.${index}` : `${index}`;
        cursor = parseValue(cursor, itemPath, itemUnindexed);
        index++;
        cursor = skipTomlWhitespaceAndComments(documentText, cursor, true);
        if (documentText[cursor] === ',') {
          cursor = skipTomlWhitespaceAndComments(documentText, cursor + 1, true);
        }
      }
      return cursor < documentText.length && documentText[cursor] === ']' ? cursor + 1 : cursor;
    };

    let currentSectionPath = '';
    let currentUnindexedSection = '';
    const arrayTableCounts = new Map<string, number>();

    let cursor = 0;
    while (cursor < documentText.length) {
      cursor = skipTomlWhitespaceAndComments(documentText, cursor, true);
      if (cursor >= documentText.length) break;

      if (documentText.startsWith('[[', cursor)) {
        const keyResult = parseDottedKey(documentText, cursor + 2);
        if (keyResult && documentText.startsWith(']]', keyResult.nextOffset)) {
          const tableKey = keyResult.parts.join('.');
          const count = arrayTableCounts.get(tableKey) ?? 0;
          arrayTableCounts.set(tableKey, count + 1);
          currentSectionPath = `${tableKey}.${count}`;
          currentUnindexedSection = tableKey;
          cursor = keyResult.nextOffset + 2;
          continue;
        }
      }

      if (documentText[cursor] === '[') {
        const keyResult = parseDottedKey(documentText, cursor + 1);
        if (keyResult && documentText[keyResult.nextOffset] === ']') {
          const tableKey = keyResult.parts.join('.');
          currentSectionPath = tableKey;
          currentUnindexedSection = tableKey;
          cursor = keyResult.nextOffset + 1;
          continue;
        }
      }

      const keyResult = parseDottedKey(documentText, cursor);
      if (keyResult) {
        const afterKey = skipTomlWhitespaceAndComments(documentText, keyResult.nextOffset, false);
        if (documentText[afterKey] === '=') {
          const keySuffix = keyResult.parts.join('.');
          const fullPath = currentSectionPath ? `${currentSectionPath}.${keySuffix}` : keySuffix;
          const fullUnindexed = currentUnindexedSection ? `${currentUnindexedSection}.${keySuffix}` : keySuffix;
          cursor = parseValue(afterKey + 1, fullPath, fullUnindexed);
          continue;
        }
      }

      // Advance to end of line if unrecognized construct
      while (cursor < documentText.length && documentText[cursor] !== '\n') cursor++;
    }

    return results;
  }
}

export const tomlExtractor = new TomlExtractor();
