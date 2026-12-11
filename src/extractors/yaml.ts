import { minimatch } from 'minimatch';
import * as YAML from 'yaml';
import { ExtractedQuery, SourceCoordinateMap, StructuredExtractor } from '../types';
import {
  CharacterSpan,
  LineMapping,
  LineOffsetSourceMap,
  offsetToPosition,
  positionToOffset,
  SegmentSourceMap,
  UnmappableSourceMap,
} from './sourcemap';

export class YamlExtractor implements StructuredExtractor {
  public format: 'yaml' = 'yaml';

  public extract(
    documentText: string,
    keyPatterns: string[] = [],
    heuristic: boolean = true
  ): ExtractedQuery[] {
    const results: ExtractedQuery[] = [];
    if (!documentText.trim()) {
      return results;
    }

    let doc: YAML.Document;
    try {
      doc = YAML.parseDocument(documentText, { keepSourceTokens: true });
      if (doc.errors && doc.errors.length > 0) {
        return results;
      }
    } catch {
      return results;
    }

    if (!doc.contents) {
      return results;
    }

    const hostLines = documentText.split(/\r?\n/);

    const matchesPattern = (path: string): boolean => {
      if (keyPatterns.length === 0) return false;
      return keyPatterns.some((pattern) =>
        minimatch(path, pattern, { dot: true, matchBase: true })
      );
    };

    const isPplHeuristic = (val: string): boolean => {
      return /^\s*(source|search)\s*=/i.test(val);
    };

    const visitNode = (node: any, currentPath: string): void => {
      if (!node) return;

      if (YAML.isMap(node)) {
        for (const pair of node.items) {
          const keyStr = String(pair.key && (pair.key as any).value !== undefined ? (pair.key as any).value : pair.key);
          const nextPath = currentPath ? `${currentPath}.${keyStr}` : keyStr;
          visitNode(pair.value, nextPath);
        }
      } else if (YAML.isSeq(node)) {
        node.items.forEach((item, index) => {
          const nextPath = `${currentPath}.${index}`;
          visitNode(item, nextPath);
        });
      } else if (YAML.isScalar(node) && typeof node.value === 'string') {
        const rawVal = node.value;
        const matchedByKey = matchesPattern(currentPath);
        const matchedByHeuristic = heuristic && isPplHeuristic(rawVal);

        if (matchedByKey || matchedByHeuristic) {
          const sourceMap = this.buildSourceMap(node, documentText, hostLines);
          results.push({
            rawText: rawVal,
            keyPath: currentPath,
            hostFormat: 'yaml',
            sourceMap,
          });
        }
      }
    };

    visitNode(doc.contents, '');
    return results;
  }

  private buildSourceMap(
    node: YAML.Scalar,
    documentText: string,
    hostLines: string[]
  ): SourceCoordinateMap {
    const textVal = String(node.value);
    const snippetLines = textVal.split(/\r?\n/);

    const range = node.range || [0, 0, 0];
    const scalarStartOffset = range[0];
    const scalarEndOffset = range[1];

    if (node.type === 'BLOCK_LITERAL') {
      const lineMap: LineMapping[] = [];
      const indicatorPos = offsetToPosition(documentText, scalarStartOffset);
      const startHostLine = indicatorPos.line + 1;

      for (let i = 0; i < snippetLines.length; i++) {
        const hostLine = startHostLine + i;
        const hostLineText = hostLines[hostLine] || '';
        const snippetLine = snippetLines[i];

        let hostColOffset = 0;
        if (snippetLine.length > 0) {
          const idx = hostLineText.indexOf(snippetLine);
          if (idx >= 0) {
            hostColOffset = idx;
          } else {
            return new UnmappableSourceMap();
          }
        } else {
          const firstLineIndent = hostLines[startHostLine]?.search(/\S/);
          hostColOffset = Math.max(firstLineIndent ?? 0, 0);
        }

        lineMap.push({ hostLine, hostColOffset });
      }
      return new LineOffsetSourceMap(lineMap);
    }

    if (node.type === 'BLOCK_FOLDED') {
      return this.buildBlockFoldedSourceMap(documentText, hostLines, scalarStartOffset, textVal);
    }

    if (node.type === 'QUOTE_DOUBLE') {
      return this.buildDoubleQuotedSourceMap(documentText, scalarStartOffset + 1, scalarEndOffset - 1, textVal);
    }

    if (node.type === 'QUOTE_SINGLE') {
      return this.buildSingleQuotedSourceMap(documentText, scalarStartOffset + 1, scalarEndOffset - 1, textVal);
    }

    // Plain scalar
    const rawContent = documentText.slice(scalarStartOffset, scalarEndOffset);
    if (rawContent === textVal) {
      const lineMap: LineMapping[] = [];
      const startPos = offsetToPosition(documentText, scalarStartOffset);
      for (let i = 0; i < snippetLines.length; i++) {
        const hostLine = startPos.line + i;
        const hostLineText = hostLines[hostLine] || '';
        const hostColOffset = i === 0 ? startPos.col : Math.max(0, hostLineText.search(/\S/));
        lineMap.push({ hostLine, hostColOffset });
      }
      return new LineOffsetSourceMap(lineMap);
    }

    return this.buildPlainFoldedSourceMap(documentText, scalarStartOffset, scalarEndOffset, textVal);
  }

  private buildBlockFoldedSourceMap(
    documentText: string,
    hostLines: string[],
    scalarStartOffset: number,
    textVal: string
  ): SourceCoordinateMap {
    const indicatorPos = offsetToPosition(documentText, scalarStartOffset);
    const startHostLine = indicatorPos.line + 1;
    if (startHostLine >= hostLines.length) return new UnmappableSourceMap();

    const firstNonEmptyLine = hostLines.slice(startHostLine).find((l) => l.trim().length > 0);
    const baseIndent = firstNonEmptyLine ? Math.max(0, firstNonEmptyLine.search(/\S/)) : 0;

    const charSpans: CharacterSpan[] = [];
    let snippetIdx = 0;
    let hostLineIdx = startHostLine;

    while (snippetIdx < textVal.length && hostLineIdx < hostLines.length) {
      const hostLineText = hostLines[hostLineIdx];
      const lineStartOffset = positionToOffset(documentText, { line: hostLineIdx, col: 0 });
      if (lineStartOffset === undefined) return new UnmappableSourceMap();

      const contentCol = Math.min(baseIndent, hostLineText.length);
      const lineContent = hostLineText.slice(contentCol);

      if (lineContent.length > 0 && textVal.startsWith(lineContent, snippetIdx)) {
        for (let i = 0; i < lineContent.length; i++) {
          charSpans.push({
            hostStartOffset: lineStartOffset + contentCol + i,
            hostEndOffset: lineStartOffset + contentCol + i + 1,
          });
        }
        snippetIdx += lineContent.length;
      } else if (lineContent.length > 0) {
        return new UnmappableSourceMap();
      }

      if (snippetIdx < textVal.length && (textVal[snippetIdx] === ' ' || textVal[snippetIdx] === '\n')) {
        const newlineOffset = lineStartOffset + hostLineText.length;
        charSpans.push({
          hostStartOffset: newlineOffset,
          hostEndOffset: Math.min(documentText.length, newlineOffset + 1),
          isEscaped: textVal[snippetIdx] === ' ',
        });
        snippetIdx++;
      }
      hostLineIdx++;
    }

    if (charSpans.length !== textVal.length) {
      return new UnmappableSourceMap();
    }
    return new SegmentSourceMap(documentText, textVal, charSpans, 'block');
  }

  private buildDoubleQuotedSourceMap(
    documentText: string,
    contentStart: number,
    contentEnd: number,
    textVal: string
  ): SourceCoordinateMap {
    const charSpans: CharacterSpan[] = [];
    let cursor = contentStart;

    while (cursor < contentEnd && charSpans.length < textVal.length) {
      const ch = documentText[cursor];
      if (ch === '\\' && cursor + 1 < contentEnd) {
        const next = documentText[cursor + 1];
        if (next === '\n' || (next === '\r' && documentText[cursor + 2] === '\n')) {
          // Escaped line break in YAML double-quoted scalar: consumes backslash, newline, and leading spaces
          cursor += next === '\r' ? 3 : 2;
          while (cursor < contentEnd && (documentText[cursor] === ' ' || documentText[cursor] === '\t')) {
            cursor++;
          }
          continue;
        }
        if (next === 'x' && cursor + 4 <= contentEnd) {
          charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 4, isEscaped: true });
          cursor += 4;
          continue;
        }
        if (next === 'u' && cursor + 6 <= contentEnd) {
          charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 6, isEscaped: true });
          cursor += 6;
          continue;
        }
        if (next === 'U' && cursor + 10 <= contentEnd) {
          charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 10, isEscaped: true });
          cursor += 10;
          continue;
        }
        charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 2, isEscaped: true });
        cursor += 2;
        continue;
      }

      if (ch === '\n' || ch === '\r') {
        const foldStart = cursor;
        if (ch === '\r' && documentText[cursor + 1] === '\n') cursor += 2;
        else cursor++;
        while (cursor < contentEnd && (documentText[cursor] === ' ' || documentText[cursor] === '\t')) {
          cursor++;
        }
        charSpans.push({ hostStartOffset: foldStart, hostEndOffset: cursor, isEscaped: true });
        continue;
      }

      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 1 });
      cursor++;
    }

    if (charSpans.length !== textVal.length) {
      return new UnmappableSourceMap();
    }
    return new SegmentSourceMap(documentText, textVal, charSpans, 'double');
  }

  private buildSingleQuotedSourceMap(
    documentText: string,
    contentStart: number,
    contentEnd: number,
    textVal: string
  ): SourceCoordinateMap {
    const charSpans: CharacterSpan[] = [];
    let cursor = contentStart;

    while (cursor < contentEnd && charSpans.length < textVal.length) {
      const ch = documentText[cursor];
      if (ch === "'" && documentText[cursor + 1] === "'") {
        charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 2, isEscaped: true });
        cursor += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        const foldStart = cursor;
        if (ch === '\r' && documentText[cursor + 1] === '\n') cursor += 2;
        else cursor++;
        while (cursor < contentEnd && (documentText[cursor] === ' ' || documentText[cursor] === '\t')) {
          cursor++;
        }
        charSpans.push({ hostStartOffset: foldStart, hostEndOffset: cursor, isEscaped: true });
        continue;
      }
      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 1 });
      cursor++;
    }

    if (charSpans.length !== textVal.length) {
      return new UnmappableSourceMap();
    }
    return new SegmentSourceMap(documentText, textVal, charSpans, 'single-yaml');
  }

  private buildPlainFoldedSourceMap(
    documentText: string,
    contentStart: number,
    contentEnd: number,
    textVal: string
  ): SourceCoordinateMap {
    const charSpans: CharacterSpan[] = [];
    let cursor = contentStart;

    while (cursor < contentEnd && charSpans.length < textVal.length) {
      const ch = documentText[cursor];
      if (ch === '\n' || ch === '\r') {
        const foldStart = cursor;
        if (ch === '\r' && documentText[cursor + 1] === '\n') cursor += 2;
        else cursor++;
        while (cursor < contentEnd && (documentText[cursor] === ' ' || documentText[cursor] === '\t')) {
          cursor++;
        }
        charSpans.push({ hostStartOffset: foldStart, hostEndOffset: cursor, isEscaped: true });
        continue;
      }
      charSpans.push({ hostStartOffset: cursor, hostEndOffset: cursor + 1 });
      cursor++;
    }

    if (charSpans.length !== textVal.length) {
      return new UnmappableSourceMap();
    }
    return new SegmentSourceMap(documentText, textVal, charSpans, 'plain');
  }
}

export const yamlExtractor = new YamlExtractor();
