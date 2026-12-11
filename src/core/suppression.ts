import { CoreDiagnostic, SourceCoordinateMap } from '../types';

export type SuppressionKind = 'disable-next-line' | 'disable-line' | 'disable' | 'enable';

export interface SuppressionDirective {
  kind: SuppressionKind;
  rules: Set<string>;
  startLine: number;
  endLine: number;
}

interface ExtractedComment {
  body: string;
  startLine: number;
  endLine: number;
}

const DIRECTIVE_REGEX = /\bppl-lint-(disable-next-line|disable-line|disable|enable)\b([^\r\n]*)/gi;

export function parseSuppressionDirectivesFromComment(
  commentBody: string,
  startLine: number,
  endLine: number
): SuppressionDirective[] {
  const directives: SuppressionDirective[] = [];
  DIRECTIVE_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DIRECTIVE_REGEX.exec(commentBody)) !== null) {
    const kind = match[1].toLowerCase() as SuppressionKind;
    const rawTail = match[2] ?? '';
    const beforeReason = rawTail.split('--')[0] ?? '';
    const tokens = beforeReason
      .split(/[\s,]+/)
      .map((token) => token.trim().toUpperCase())
      .filter((token) => token.length > 0 && /^[A-Z0-9_*]+$/.test(token));
    const rules = tokens.length > 0 ? new Set(tokens) : new Set(['*']);
    directives.push({ kind, rules, startLine, endLine });
  }
  return directives;
}

export function extractComments(text: string): ExtractedComment[] {
  const comments: ExtractedComment[] = [];
  let i = 0;
  let line = 0;

  while (i < text.length) {
    const ch = text[i];

    if (ch === '\n') {
      line++;
      i++;
      continue;
    }

    // String or backtick literals
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i++;
      while (i < text.length) {
        const c = text[i];
        if (c === '\n') {
          line++;
          i++;
          if (quote !== '`') break;
          continue;
        }
        if (c === '\\' && quote !== '`') {
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Line comment: // ... or # ...
    if ((ch === '/' && text[i + 1] === '/') || ch === '#') {
      const prefixLen = ch === '#' ? 1 : 2;
      i += prefixLen;
      const start = i;
      const startLine = line;
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
      comments.push({
        body: text.slice(start, i),
        startLine,
        endLine: line,
      });
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      const start = i;
      const startLine = line;
      let end = text.length;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          end = i;
          i += 2;
          break;
        }
        if (text[i] === '\n') {
          line++;
        }
        i++;
      }
      comments.push({
        body: text.slice(start, end),
        startLine,
        endLine: line,
      });
      continue;
    }

    i++;
  }

  return comments;
}

function isCommentOrEmptyLine(lineText: string): boolean {
  const trimmed = lineText.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/*') && trimmed.endsWith('*/')) return true;
  return false;
}

export class SuppressionMatcher {
  private readonly lineRules = new Map<number, Set<string>>();
  private readonly blockDirectives: SuppressionDirective[] = [];

  constructor(text: string) {
    const lines = text.split(/\r?\n/);
    const comments = extractComments(text);

    for (const comment of comments) {
      const directives = parseSuppressionDirectivesFromComment(
        comment.body,
        comment.startLine,
        comment.endLine
      );
      for (const directive of directives) {
        if (directive.kind === 'disable-line') {
          this.addLineRules(directive.endLine, directive.rules);
        } else if (directive.kind === 'disable-next-line') {
          let targetLine = directive.endLine + 1;
          this.addLineRules(targetLine, directive.rules);
          while (targetLine < lines.length && isCommentOrEmptyLine(lines[targetLine])) {
            targetLine++;
            this.addLineRules(targetLine, directive.rules);
          }
        } else {
          this.blockDirectives.push(directive);
        }
      }
    }
  }

  private addLineRules(line: number, rules: ReadonlySet<string>): void {
    let existing = this.lineRules.get(line);
    if (!existing) {
      existing = new Set<string>();
      this.lineRules.set(line, existing);
    }
    for (const rule of rules) {
      existing.add(rule);
    }
  }

  public isSuppressed(line: number, code: string): boolean {
    const normalizedCode = code.toUpperCase();
    const lineSet = this.lineRules.get(line);
    if (lineSet && (lineSet.has('*') || lineSet.has(normalizedCode))) {
      return true;
    }

    let active = false;
    for (const directive of this.blockDirectives) {
      if (directive.startLine > line) break;
      const matches = directive.rules.has('*') || directive.rules.has(normalizedCode);
      if (!matches) continue;
      if (directive.kind === 'disable') {
        active = true;
      } else if (directive.kind === 'enable') {
        active = false;
      }
    }
    return active;
  }
}

export function filterSuppressedDiagnostics(
  queryText: string,
  diagnostics: readonly CoreDiagnostic[]
): CoreDiagnostic[] {
  if (!queryText || diagnostics.length === 0 || !/ppl-lint-(?:disable|enable)/i.test(queryText)) {
    return [...diagnostics];
  }
  const matcher = new SuppressionMatcher(queryText);
  return diagnostics.filter(
    (diagnostic) => !matcher.isSuppressed(diagnostic.span.start.line, diagnostic.code)
  );
}

export function isHostDiagnosticSuppressed(
  hostMatcher: SuppressionMatcher | undefined,
  sourceMap: SourceCoordinateMap,
  diagnostic: CoreDiagnostic,
  hostStartLine: number
): boolean {
  if (!hostMatcher) return false;
  if (hostMatcher.isSuppressed(hostStartLine, diagnostic.code)) {
    return true;
  }
  const queryOrigin = sourceMap.translate({
    start: { line: 0, col: 0, offset: 0 },
    end: { line: 0, col: 0, offset: 0 },
  });
  if (queryOrigin) {
    if (hostMatcher.isSuppressed(queryOrigin.start.line, diagnostic.code)) {
      return true;
    }
    if (queryOrigin.start.line > 0 && hostMatcher.isSuppressed(queryOrigin.start.line - 1, diagnostic.code)) {
      return true;
    }
  }
  return false;
}
