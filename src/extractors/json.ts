import * as jsonc from 'jsonc-parser';
import { minimatch } from 'minimatch';
import { ExtractedQuery, HostFormat, SourceCoordinateMap, StructuredExtractor } from '../types';
import { CharacterSpan, SegmentSourceMap, UnmappableSourceMap } from './sourcemap';

export function buildJsonStringSourceMap(
  documentText: string,
  nodeOffset: number,
  nodeLength: number,
  decodedValue: string
): SourceCoordinateMap {
  const contentStart = nodeOffset + 1;
  const contentEnd = nodeOffset + nodeLength - 1;
  const charSpans: CharacterSpan[] = [];
  let cursor = contentStart;

  while (cursor < contentEnd) {
    const ch = documentText[cursor];
    if (ch === '\\' && cursor + 1 < contentEnd) {
      const next = documentText[cursor + 1];
      if (next === 'u' && cursor + 6 <= contentEnd && /^[0-9a-fA-F]{4}$/.test(documentText.slice(cursor + 2, cursor + 6))) {
        charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 6, isEscaped: true });
        cursor += 6;
        continue;
      }
      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 2, isEscaped: true });
      cursor += 2;
      continue;
    }
    charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 1 });
    cursor++;
  }

  if (charSpans.length !== decodedValue.length) {
    return new UnmappableSourceMap();
  }
  return new SegmentSourceMap(documentText, decodedValue, charSpans, 'double');
}

export class JsonExtractor implements StructuredExtractor {
  public format: HostFormat;

  constructor(format: 'json' | 'ndjson' = 'json') {
    this.format = format;
  }

  public extract(
    documentText: string,
    keyPatterns: string[] = [],
    heuristic: boolean = false
  ): ExtractedQuery[] {
    const results: ExtractedQuery[] = [];
    if (!documentText.trim()) {
      return results;
    }

    const matchesPattern = (path: string, unindexedPath?: string): boolean => {
      if (keyPatterns.length === 0) return false;
      return keyPatterns.some((pattern) => {
        const cleaned = pattern.replace(/^\$\.\.?/, '');
        if (minimatch(path, pattern, { dot: true, matchBase: true }) ||
            minimatch(path, cleaned, { dot: true, matchBase: true })) {
          return true;
        }
        if (unindexedPath) {
          return (
            minimatch(unindexedPath, pattern, { dot: true, matchBase: true }) ||
            minimatch(unindexedPath, cleaned, { dot: true, matchBase: true })
          );
        }
        return false;
      });
    };

    const isPplHeuristic = (val: string): boolean => {
      return /^\s*(source|search)\s*=/i.test(val);
    };

    const traverse = (
      node: jsonc.Node,
      currentPath: string,
      baseOffset: number,
      unindexedPath: string
    ): void => {
      if (!node) return;

      if (node.type === 'object' && node.children) {
        for (const child of node.children) {
          if (child.type === 'property' && child.children?.length === 2) {
            const keyNode = child.children[0];
            const valNode = child.children[1];
            const keyStr = String(keyNode.value);
            const nextPath = currentPath ? `${currentPath}.${keyStr}` : keyStr;
            const nextUnindexed = unindexedPath ? `${unindexedPath}.${keyStr}` : keyStr;

            if (valNode.type === 'string' && typeof valNode.value === 'string') {
              const rawVal = valNode.value;
              const matchedByKey = matchesPattern(nextPath, nextUnindexed);
              const matchedByHeuristic = heuristic && isPplHeuristic(rawVal);

              if (matchedByKey || matchedByHeuristic) {
                const sourceMap = buildJsonStringSourceMap(
                  documentText,
                  baseOffset + valNode.offset,
                  valNode.length,
                  rawVal
                );
                results.push({
                  rawText: rawVal,
                  keyPath: nextPath,
                  hostFormat: this.format,
                  sourceMap,
                });
              }
            } else {
              traverse(valNode, nextPath, baseOffset, nextUnindexed);
            }
          }
        }
      } else if (node.type === 'array' && node.children) {
        node.children.forEach((child, index) => {
          const nextPath = currentPath ? `${currentPath}.${index}` : `${index}`;
          const nextUnindexed = unindexedPath ? `${unindexedPath}.${index}` : `${index}`;
          if (child.type === 'string' && typeof child.value === 'string') {
            const rawVal = child.value;
            const matchedByKey = matchesPattern(nextPath, nextUnindexed);
            const matchedByHeuristic = heuristic && isPplHeuristic(rawVal);

            if (matchedByKey || matchedByHeuristic) {
              const sourceMap = buildJsonStringSourceMap(
                documentText,
                baseOffset + child.offset,
                child.length,
                rawVal
              );
              results.push({
                rawText: rawVal,
                keyPath: nextPath,
                hostFormat: this.format,
                sourceMap,
              });
            }
          } else {
            traverse(child, nextPath, baseOffset, nextUnindexed);
          }
        });
      }
    };

    const isNdjsonInput = this.format === 'ndjson' || this.looksLikeNdjson(documentText);
    if (isNdjsonInput) {
      let lineStartOffset = 0;
      let recordIndex = 0;
      for (const rawLine of documentText.split('\n')) {
        const lineText = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (lineText.trim().length > 0) {
          const errors: jsonc.ParseError[] = [];
          const rootNode = jsonc.parseTree(lineText, errors);
          if (rootNode && errors.length === 0) {
            traverse(rootNode, `${recordIndex}`, lineStartOffset, '');
            recordIndex++;
          }
        }
        lineStartOffset += rawLine.length + 1;
      }
      return results;
    }

    const rootNode = jsonc.parseTree(documentText);
    if (!rootNode) {
      return results;
    }

    traverse(rootNode, '', 0, '');
    return results;
  }

  private looksLikeNdjson(documentText: string): boolean {
    const nonEmptyLines = documentText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return nonEmptyLines.length > 1 && nonEmptyLines.every((l) => l.startsWith('{') && l.endsWith('}'));
  }
}

export const jsonExtractor = new JsonExtractor('json');
export const ndjsonExtractor = new JsonExtractor('ndjson');
