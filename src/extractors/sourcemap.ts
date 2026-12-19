import { HostPosition, HostRange, SourceCoordinateMap, Span } from '../types';

export class UnmappableSourceMap implements SourceCoordinateMap {
  public translate(_snippetSpan?: Span): undefined {
    return undefined;
  }

  public toSnippet(_position?: HostPosition, _snippetText?: string): undefined {
    return undefined;
  }

  public isEditSafe(_snippetSpan?: Span): boolean {
    return false;
  }

  public formatReplacement(_snippetSpan?: Span, _replacement?: string): undefined {
    return undefined;
  }
}

export function offsetToPosition(text: string, offset: number): HostPosition {
  let line = 0;
  let col = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') {
      line++;
      col = 0;
    } else {
      col++;
    }
  }
  return { line, col };
}

export function positionToOffset(text: string, position: HostPosition): number | undefined {
  if (position.line < 0 || position.col < 0) return undefined;
  let currentLine = 0;
  let lineStart = 0;

  for (let i = 0; i <= text.length; i++) {
    if (currentLine === position.line) {
      let lineEnd = text.indexOf('\n', lineStart);
      if (lineEnd < 0) lineEnd = text.length;
      if (lineEnd > lineStart && text[lineEnd - 1] === '\r') lineEnd--;
      if (position.col > lineEnd - lineStart) return undefined;
      return lineStart + position.col;
    }
    const nextNewline = text.indexOf('\n', i);
    if (nextNewline < 0) return undefined;
    currentLine++;
    lineStart = nextNewline + 1;
    i = nextNewline;
  }
  return undefined;
}

export interface LineMapping {
  hostLine: number;
  hostColOffset: number;
}

export class LineOffsetSourceMap implements SourceCoordinateMap {
  constructor(private readonly lineMap: LineMapping[]) {}

  public toSnippet(position: HostPosition, snippetText: string): HostPosition | undefined {
    const lines = snippetText.split(/\r?\n/);
    for (let index = 0; index < this.lineMap.length; index++) {
      const mapping = this.lineMap[index];
      const col = position.col - mapping.hostColOffset;
      if (position.line === mapping.hostLine && col >= 0 && col <= (lines[index]?.length ?? -1)) {
        return { line: index, col };
      }
    }
    return undefined;
  }

  public translate(snippetSpan: Span): HostRange | undefined {
    if (this.lineMap.length === 0) {
      return undefined;
    }

    const startMapping = this.lineMap[snippetSpan.start.line];
    const endMapping = this.lineMap[snippetSpan.end.line];
    if (!startMapping || !endMapping) return undefined;

    return {
      start: {
        line: startMapping.hostLine,
        col: Math.max(0, startMapping.hostColOffset + snippetSpan.start.col),
      },
      end: {
        line: endMapping.hostLine,
        col: Math.max(0, endMapping.hostColOffset + snippetSpan.end.col),
      },
    };
  }

  public isEditSafe(snippetSpan: Span): boolean {
    return this.translate(snippetSpan) !== undefined;
  }

  public formatReplacement(snippetSpan: Span, replacement: string): string | undefined {
    if (!this.isEditSafe(snippetSpan)) return undefined;
    return replacement;
  }
}

export interface CharacterSpan {
  hostStartOffset: number;
  hostEndOffset: number;
  isEscaped?: boolean;
}

export type HostStringStyle = 'plain' | 'double' | 'single-yaml' | 'single-toml' | 'block';

export class SegmentSourceMap implements SourceCoordinateMap {
  constructor(
    private readonly documentText: string,
    private readonly snippetText: string,
    private readonly charSpans: readonly CharacterSpan[],
    private readonly stringStyle: HostStringStyle = 'plain'
  ) {}

  private snippetIndex(pos: { line: number; col: number; offset?: number }): number | undefined {
    if (pos.line > 0 || pos.col > 0) {
      const computed = positionToOffset(this.snippetText, { line: pos.line, col: pos.col });
      if (computed !== undefined) return computed;
    }
    if (typeof pos.offset === 'number' && pos.offset >= 0 && pos.offset <= this.snippetText.length) {
      return pos.offset;
    }
    return positionToOffset(this.snippetText, { line: pos.line, col: pos.col });
  }

  public translate(snippetSpan: Span): HostRange | undefined {
    if (this.charSpans.length === 0) return undefined;
    const startIdx = this.snippetIndex(snippetSpan.start);
    const endIdx = this.snippetIndex(snippetSpan.end);
    if (startIdx === undefined || endIdx === undefined) return undefined;
    if (startIdx < 0 || endIdx > this.charSpans.length || startIdx > endIdx) return undefined;

    if (startIdx === endIdx) {
      const hostOffset = startIdx < this.charSpans.length
        ? this.charSpans[startIdx].hostStartOffset
        : this.charSpans[this.charSpans.length - 1].hostEndOffset;
      const hostPos = offsetToPosition(this.documentText, hostOffset);
      return { start: hostPos, end: hostPos };
    }

    const hostStart = offsetToPosition(this.documentText, this.charSpans[startIdx].hostStartOffset);
    const hostEnd = offsetToPosition(this.documentText, this.charSpans[endIdx - 1].hostEndOffset);
    return { start: hostStart, end: hostEnd };
  }

  public toSnippet(position: HostPosition, snippetText: string = this.snippetText): HostPosition | undefined {
    if (this.charSpans.length === 0) return undefined;
    const hostOffset = positionToOffset(this.documentText, position);
    if (hostOffset === undefined) return undefined;

    for (let i = 0; i < this.charSpans.length; i++) {
      const span = this.charSpans[i];
      if (hostOffset >= span.hostStartOffset && hostOffset < span.hostEndOffset) {
        return offsetToPosition(snippetText, i);
      }
      if (hostOffset === span.hostEndOffset &&
          (i === this.charSpans.length - 1 || snippetText[i] === '\n' || this.charSpans[i + 1].hostStartOffset > hostOffset)) {
        const targetIdx = snippetText[i] === '\n' ? i : i + 1;
        return offsetToPosition(snippetText, targetIdx);
      }
    }
    return undefined;
  }

  public isEditSafe(snippetSpan: Span): boolean {
    return this.formatReplacement(snippetSpan, '') !== undefined;
  }

  public formatReplacement(snippetSpan: Span, replacement: string): string | undefined {
    const hostRange = this.translate(snippetSpan);
    if (!hostRange) return undefined;
    switch (this.stringStyle) {
      case 'double':
        return replacement
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '\\r')
          .replace(/\t/g, '\\t');
      case 'single-yaml':
        if (replacement.includes('\n')) return undefined;
        return replacement.replace(/'/g, "''");
      case 'single-toml':
        if (replacement.includes("'") || replacement.includes('\n')) return undefined;
        return replacement;
      case 'block':
      case 'plain':
      default:
        if (replacement.includes('\n') && hostRange.start.line === hostRange.end.line) return undefined;
        return replacement;
    }
  }
}
