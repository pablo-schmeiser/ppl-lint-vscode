import { describe, expect, it } from 'vitest';
import { PplLinter } from '../../src/core/linter';
import { parseIndexTemplateDocuments } from '../../src/core/indexTemplates';
import { extractQueries, resolveKeyPatterns } from '../../src/extractors/extractor';
import { LineOffsetSourceMap, UnmappableSourceMap } from '../../src/extractors/sourcemap';
import { Span } from '../../src/types';

describe('SourceCoordinateMap', () => {
  it('translates snippet coordinates to host coordinates using line mappings', () => {
    const map = new LineOffsetSourceMap([
      { hostLine: 5, hostColOffset: 4 },
      { hostLine: 6, hostColOffset: 4 },
    ]);

    const span: Span = {
      start: { line: 1, col: 2, offset: 0 },
      end: { line: 1, col: 6, offset: 4 },
    };

    const translated = map.translate(span)!;
    expect(translated.start).toEqual({ line: 6, col: 6 });
    expect(translated.end).toEqual({ line: 6, col: 10 });
    expect(map.toSnippet({ line: 6, col: 6 }, 'source=logs\n| where status > 0')).toEqual({ line: 1, col: 2 });
    expect(map.toSnippet({ line: 6, col: 3 }, 'source=logs\n| where status > 0')).toBeUndefined();
    expect(map.toSnippet({ line: 6, col: 50 }, 'source=logs\n| where status > 0')).toBeUndefined();
  });
});

describe('YAML Extractor', () => {
  it('extracts queries from YAML block literal with correct host coordinates', () => {
    const yaml = `name: Sample Alert
rule:
  threshold: 10
  query: |
    source=http_logs
    | where status >= 500
`;

    const queries = extractQueries(yaml, 'yaml', ['rule.query'], false);
    expect(queries).toHaveLength(1);
    expect(queries[0].keyPath).toBe('rule.query');
    expect(queries[0].rawText).toContain('source=http_logs');

    // Translate second line ("| where status >= 500", starting at col 2 with 'where')
    const snippetSpan: Span = {
      start: { line: 1, col: 2, offset: 0 },
      end: { line: 1, col: 7, offset: 5 },
    };

    const hostRange = queries[0].sourceMap.translate(snippetSpan)!;
    // query is on line 3 (0-indexed: 4 for source=http_logs, 5 for | where status >= 500)
    expect(hostRange.start.line).toBe(5);
    // Indentation is 4 spaces + col 2 = col 6
    expect(hostRange.start.col).toBe(6);
  });

  it('extracts multiple queries matching wildcard key patterns', () => {
    const yaml = `detectors:
  primary:
    query: "source=web | where status == 500"
  secondary:
    query: "source=db | stats count()"
`;

    const queries = extractQueries(yaml, 'yaml', ['detectors.*.query'], false);
    expect(queries).toHaveLength(2);
    expect(queries.map((q) => q.keyPath)).toEqual([
      'detectors.primary.query',
      'detectors.secondary.query',
    ]);
  });

  it('handles heuristic detection when key is not explicitly listed', () => {
    const yaml = `custom_config:
  unlisted_key: "source=telemetry | head 10"
`;

    const queries = extractQueries(yaml, 'yaml', [], true);
    expect(queries).toHaveLength(1);
    expect(queries[0].keyPath).toBe('custom_config.unlisted_key');
  });

  it('recovers gracefully from malformed YAML', () => {
    const malformed = `invalid: [unclosed`;
    const queries = extractQueries(malformed, 'yaml', ['*'], true);
    expect(queries).toEqual([]);
  });

  it('maps decoded double-quoted, single-quoted, and folded YAML scalars to exact host character coordinates', () => {
    const doubleQuotedYaml = 'query: "source=logs\\n| stat count()"';
    const [dqQuery] = extractQueries(doubleQuotedYaml, 'yaml', ['query'], false);
    const statOffset = dqQuery.rawText.indexOf('stat');
    const statSpan: Span = {
      start: { line: 1, col: 2, offset: statOffset },
      end: { line: 1, col: 6, offset: statOffset + 4 },
    };
    const dqMapped = dqQuery.sourceMap.translate(statSpan);
    expect(dqMapped).toEqual({
      start: { line: 0, col: doubleQuotedYaml.indexOf('stat') },
      end: { line: 0, col: doubleQuotedYaml.indexOf('stat') + 4 },
    });
    expect(dqQuery.sourceMap.toSnippet({ line: 0, col: doubleQuotedYaml.indexOf('stat') }, dqQuery.rawText)).toEqual({
      line: 1,
      col: 2,
    });
    expect(dqQuery.sourceMap.formatReplacement?.(statSpan, 'line1\n"line2"')).toBe('line1\\n\\"line2\\"');

    const foldedYaml = 'query: >\n  source=logs\n  | stat count()\n';
    const [foldedQuery] = extractQueries(foldedYaml, 'yaml', ['query'], false);
    const foldedStatIdx = foldedQuery.rawText.indexOf('stat');
    const foldedMapped = foldedQuery.sourceMap.translate({
      start: { line: 0, col: foldedStatIdx, offset: foldedStatIdx },
      end: { line: 0, col: foldedStatIdx + 4, offset: foldedStatIdx + 4 },
    });
    expect(foldedMapped).toEqual({
      start: { line: 2, col: 4 },
      end: { line: 2, col: 8 },
    });
    expect(foldedQuery.sourceMap.toSnippet({ line: 2, col: 4 }, foldedQuery.rawText)).toEqual({
      line: 0,
      col: foldedStatIdx,
    });

    const unmappable = new UnmappableSourceMap();
    expect(unmappable.translate({
      start: { line: 0, col: 0, offset: 0 },
      end: { line: 0, col: 6, offset: 6 },
    })).toBeUndefined();
  });
});

describe('JSON Extractor', () => {
  it('extracts queries from JSON document with exact quotes offset', () => {
    const json = JSON.stringify(
      {
        id: 'dash-1',
        savedSearch: {
          ppl_query: 'source=metrics | stats avg(cpu)',
        },
      },
      null,
      2
    );

    const queries = extractQueries(json, 'json', ['savedSearch.ppl_query'], false);
    expect(queries).toHaveLength(1);
    expect(queries[0].rawText).toBe('source=metrics | stats avg(cpu)');

    const span: Span = {
      start: { line: 0, col: 0, offset: 0 },
      end: { line: 0, col: 6, offset: 6 },
    };

    const hostRange = queries[0].sourceMap.translate(span)!;
    expect(hostRange.start.line).toBeGreaterThan(0);
    expect(hostRange.start.col).toBeGreaterThan(0);
  });

  it('maps escaped JSON strings to exact host character coordinates and extracts NDJSON lines', () => {
    const jsonText = '{"query":"source=logs\\n| stat count()"}';
    const [query] = extractQueries(jsonText, 'json', ['query'], false);
    expect(query.rawText).toContain('\n');
    const jsonStatSpan: Span = {
      start: { line: 1, col: 2, offset: 14 },
      end: { line: 1, col: 6, offset: 18 },
    };
    const mapped = query.sourceMap.translate(jsonStatSpan);
    expect(mapped).toEqual({
      start: { line: 0, col: jsonText.indexOf('stat') },
      end: { line: 0, col: jsonText.indexOf('stat') + 4 },
    });
    expect(query.sourceMap.formatReplacement?.(jsonStatSpan, 'stats\n"count"')).toBe('stats\\n\\"count\\"');

    const ndjson = [
      '{"id":"1","attributes":{"query":"source=logs | head 5"}}',
      '{"id":"2","attributes":{"query":"source=metrics\\n| stat avg(cpu)"}}',
    ].join('\n');
    const ndjsonQueries = extractQueries(ndjson, 'ndjson', ['*.query'], false);
    expect(ndjsonQueries).toHaveLength(2);
    expect(ndjsonQueries[0].keyPath).toBe('0.attributes.query');
    expect(ndjsonQueries[1].keyPath).toBe('1.attributes.query');
    const secondStatOffset = ndjsonQueries[1].rawText.indexOf('stat');
    const secondMapped = ndjsonQueries[1].sourceMap.translate({
      start: { line: 1, col: 2, offset: secondStatOffset },
      end: { line: 1, col: 6, offset: secondStatOffset + 4 },
    });
    expect(secondMapped?.start.line).toBe(1);
    expect(secondMapped?.start.col).toBe(ndjson.split('\n')[1].indexOf('stat'));
  });
});

describe('TOML Extractor', () => {
  it('extracts queries from TOML sections with multiline string literals', () => {
    const toml = `[transforms.filter_logs]
type = "filter"
query = """
source=app_logs
| where level == 'ERROR'
"""
`;

    const queries = extractQueries(toml, 'toml', ['transforms.*.query'], false);
    expect(queries).toHaveLength(1);
    expect(queries[0].keyPath).toBe('transforms.filter_logs.query');
    expect(queries[0].rawText).toContain('source=app_logs');
  });

  it('handles malformed TOML gracefully', () => {
    const malformed = `[invalid toml\nkey = `;
    const queries = extractQueries(malformed, 'toml', ['*'], true);
    expect(queries).toEqual([]);
  });

  it('maps escaped TOML basic strings to exact host character coordinates and supports inline tables, quoted keys, and array-of-tables', () => {
    const tomlText = 'query = "source=logs\\n| stat count()"';
    const [query] = extractQueries(tomlText, 'toml', ['query'], false);
    expect(query.rawText).toBe('source=logs\n| stat count()');
    const statIdx = query.rawText.indexOf('stat');
    expect(query.sourceMap.translate({
      start: { line: 1, col: 2, offset: statIdx },
      end: { line: 1, col: 6, offset: statIdx + 4 },
    })).toEqual({
      start: { line: 0, col: tomlText.indexOf('stat') },
      end: { line: 0, col: tomlText.indexOf('stat') + 4 },
    });

    const complexToml = `
["service.panel"]
"ppl.query" = "source=logs | head 5"

[[detectors]]
rule = { query = "source=auth | where status == 401", enabled = true }

[[detectors]]
rule = { query = 'source=network | stats count()' }
`;
    const extracted = extractQueries(complexToml, 'toml', ['*'], true);
    expect(extracted.map((q) => ({ keyPath: q.keyPath, rawText: q.rawText }))).toEqual([
      { keyPath: 'service.panel.ppl.query', rawText: 'source=logs | head 5' },
      { keyPath: 'detectors.0.rule.query', rawText: 'source=auth | where status == 401' },
      { keyPath: 'detectors.1.rule.query', rawText: 'source=network | stats count()' },
    ]);
  });

  it('maps indented TOML multiline text at its original column', () => {
    const text = '[section]\nquery = """\n  source=logs\n  | stat count()\n"""\n';
    const [query] = extractQueries(text, 'toml', ['section.query'], false);
    const start = query.rawText.indexOf('stat');
    const mapped = query.sourceMap.translate({
      start: { line: 1, col: 4, offset: start },
      end: { line: 1, col: 8, offset: start + 4 },
    });
    expect(mapped?.start).toEqual({ line: 3, col: 4 });
  });

  it('correctly advances past multiline string and continues parsing subsequent keys', () => {
    const toml = `[section]
query1 = """
source=app_logs
| where level == 'ERROR'
"""
query2 = "source=audit | stats count()"
`;
    const queries = extractQueries(toml, 'toml', ['section.*'], false);
    expect(queries).toHaveLength(2);
    expect(queries[0].keyPath).toBe('section.query1');
    expect(queries[1].keyPath).toBe('section.query2');
  });

  it('extracts single-line queries with varied indentation and whitespace around equals', () => {
    const toml = `
    [telemetry]
      nested.key   =   "source=metrics | head 5"
      other_key='source=events | where code == 200'
`;
    const queries = extractQueries(toml, 'toml', ['telemetry.*'], false);
    expect(queries).toHaveLength(2);
    expect(queries[0].keyPath).toBe('telemetry.nested.key');
    expect(queries[0].rawText).toBe('source=metrics | head 5');
    expect(queries[1].keyPath).toBe('telemetry.other_key');
    expect(queries[1].rawText).toBe('source=events | where code == 200');
  });
});

describe('User-Defined Key Pattern Resolution', () => {
  const defaultPatterns = ['query', 'ppl', 'rule.query', '*.query'];

  it('extends default key patterns when additionalKeyPatterns are provided', () => {
    const resolved = resolveKeyPatterns(defaultPatterns, {
      additional: ['custom_ppl', 'sigma.*.condition'],
    });

    expect(resolved).toContain('query');
    expect(resolved).toContain('custom_ppl');
    expect(resolved).toContain('sigma.*.condition');
    expect(resolved).toHaveLength(6);
  });

  it('excludes specific patterns via excludeKeyPatterns', () => {
    const resolved = resolveKeyPatterns(defaultPatterns, {
      exclude: ['ppl', '*.query'],
    });

    expect(resolved).toContain('query');
    expect(resolved).toContain('rule.query');
    expect(resolved).not.toContain('ppl');
    expect(resolved).not.toContain('*.query');
  });

  it('excludes specific patterns via inline !pattern negation', () => {
    const resolved = resolveKeyPatterns(defaultPatterns, {
      additional: ['my_query', '!query', '!rule.query'],
    });

    expect(resolved).toContain('my_query');
    expect(resolved).toContain('ppl');
    expect(resolved).not.toContain('query');
    expect(resolved).not.toContain('rule.query');
  });

  it('replaces all defaults when overrideDefaults is true', () => {
    const resolved = resolveKeyPatterns(defaultPatterns, {
      overrideDefaults: true,
      additional: ['only_this_key'],
    });

    expect(resolved).toEqual(['only_this_key']);
  });

  it('extracts queries with resolved key patterns in structured documents', () => {
    const yaml = `
custom_key: "source=logs | where code == 200"
default_query: "source=legacy | stats count()"
`;

    // With defaults overridden: only custom_key should be extracted
    const effectivePatterns = resolveKeyPatterns(['default_query'], {
      overrideDefaults: true,
      additional: ['custom_key'],
    });

    const queries = extractQueries(yaml, 'yaml', effectivePatterns, false);
    expect(queries).toHaveLength(1);
    expect(queries[0].keyPath).toBe('custom_key');
    expect(queries[0].rawText).toBe('source=logs | where code == 200');
  });
});

describe('Template Placeholder Support ({{...}} and ${...})', () => {
  it('lints parameterized queries without false syntax or schema errors while catching real errors', () => {
    const templates = parseIndexTemplateDocuments([
      {
        name: 'logs-template',
        index_patterns: ['logs-*'],
        template: {
          mappings: {
            properties: {
              status: { type: 'integer' },
              host: { type: 'keyword' },
            },
          },
        },
      },
    ]);
    const linter = new PplLinter();

    // Valid parameterized query with Jinja/Mustache and env placeholders
    const validDiags = linter.lint(
      'source=logs-{{env}}-* | where status == {{status_code}} and {{dynamic_field}} != "" | dedup {{dedup_limit}} host | head ${max_rows}',
      templates,
      true
    );
    expect(validDiags).toEqual([]);

    // Valid query where entire source index is a placeholder
    const dynamicSourceDiags = linter.lint(
      'source={{index_pattern}} | where status >= 500 | head {{limit}}',
      templates,
      true
    );
    expect(dynamicSourceDiags).toEqual([]);

    // Still catches real unknown field or unknown command errors alongside placeholders
    const invalidFieldDiags = linter.lint(
      'source=logs-{{env}}-* | where status == {{status_code}} | fields nonexistent_field',
      templates,
      true
    );
    expect(invalidFieldDiags.map((d) => d.code)).toEqual(['PPL012']);
  });
});
