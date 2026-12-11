import { describe, expect, it } from 'vitest';
import { PplLinter } from '../../src/core/linter';
import { applyCompatibilityExceptions, parseOpenSearchVersion } from '../../src/core/compatibility';
import { parsePpl } from '../../src/core/parser/parser';
import { findClosestMatch, levenshtein } from '../../src/core/rules/rule';
import { DefaultRuleContext } from '../../src/core/rules/rule';

describe('Levenshtein string matching helper', () => {
  it('computes edit distance accurately', () => {
    expect(levenshtein('stats', 'stat')).toBe(1);
    expect(levenshtein('where', 'wehre')).toBe(2);
    expect(levenshtein('fields', 'fieds')).toBe(1);
    expect(levenshtein('count', 'count')).toBe(0);
  });

  it('finds closest command candidates', () => {
    const candidates = ['where', 'fields', 'stats', 'eval', 'sort', 'dedup'];
    expect(findClosestMatch('stat', candidates)).toBe('stats');
    expect(findClosestMatch('wehre', candidates)).toBe('where');
    expect(findClosestMatch('filds', candidates)).toBe('fields');
  });
});

describe('Diagnostic Rules Catalog', () => {
  const linter = new PplLinter();

  it('PPL001: reports syntax errors', () => {
    const query = 'source=logs | where (status == 200';
    const diagnostics = linter.lint(query);

    const ppl001 = diagnostics.filter((d) => d.code === 'PPL001');
    expect(ppl001.length).toBeGreaterThan(0);
    expect(ppl001[0].severity).toBe('error');
  });

  it('PPL001: reports unclosed string literal and unclosed backtick identifier', () => {
    const queryStr = "source=logs | where name = 'unclosed";
    const diagsStr = linter.lint(queryStr);
    const ppl001Str = diagsStr.find(
      (d) => d.code === 'PPL001' && d.message.includes('Unclosed string literal')
    );
    expect(ppl001Str).toBeDefined();
    expect(ppl001Str?.severity).toBe('error');

    const queryIdent = 'source=logs | where `unclosed_col == 1';
    const diagsIdent = linter.lint(queryIdent);
    const ppl001Ident = diagsIdent.find(
      (d) => d.code === 'PPL001' && d.message.includes('Unclosed identifier')
    );
    expect(ppl001Ident).toBeDefined();
    expect(ppl001Ident?.severity).toBe('error');
  });

  it('PPL002: reports missing source without inventing an index', () => {
    const query = 'where age > 30';
    const diagnostics = linter.lint(query);

    const ppl002 = diagnostics.find((d) => d.code === 'PPL002');
    expect(ppl002).toBeDefined();
    expect(ppl002?.severity).toBe('error');
    expect(ppl002?.data).toBeUndefined();
  });

  it('PPL003: reports unknown command and suggests closest match', () => {
    const query = 'source=logs | stat count()';
    const diagnostics = linter.lint(query);

    const ppl003 = diagnostics.find((d) => d.code === 'PPL003');
    expect(ppl003).toBeDefined();
    expect(ppl003?.severity).toBe('error');
    expect(ppl003?.message).toContain("Did you mean 'stats'?");
    expect(ppl003?.data?.suggestion).toBe('stats');
  });

  it('PPL004: reports invalid arguments for standard commands', () => {
    const query = 'source=logs | sort';
    const diagnostics = linter.lint(query);

    const ppl004 = diagnostics.find((d) => d.code === 'PPL004');
    expect(ppl004).toBeDefined();
    expect(ppl004?.severity).toBe('error');
    expect(ppl004?.message).toContain("'sort' command requires at least one sort field");
  });

  it('PPL005: reports unknown function in expression/aggregation', () => {
    const query = 'source=logs | stats unknow_func(bytes)';
    const diagnostics = linter.lint(query);

    const ppl005 = diagnostics.find((d) => d.code === 'PPL005');
    expect(ppl005).toBeDefined();
    expect(ppl005?.severity).toBe('warning');
    expect(ppl005?.message).toContain("Unknown function 'unknow_func'");
  });

  it('checks function calls inside IN lists', () => {
    const diagnostics = linter.lint('source=logs | where status IN (known_value, unknow_func(status))');
    expect(diagnostics.some((diagnostic) => diagnostic.code === 'PPL005')).toBe(true);
    expect(diagnostics.some((diagnostic) => diagnostic.code === 'PPL001')).toBe(false);
  });

  it('PPL006: warns when filter is placed after heavy operations (sort/stats/dedup)', () => {
    const query = 'source=logs | sort bytes | where status == 200';
    const diagnostics = linter.lint(query);

    const ppl006 = diagnostics.find((d) => d.code === 'PPL006');
    expect(ppl006).toBeDefined();
    expect(ppl006?.severity).toBe('warning');
    expect(ppl006?.message).toContain("placed after heavy command 'sort'");
  });

  it('accepts both equality operators in conditions without warnings', () => {
    const queries = [
      'source=logs | where status = 200',
      'source=logs | where status == 200',
      'source=logs | where not (status = 200)',
      'source=logs | where isnull(status = 200)',
    ];

    for (const query of queries) {
      expect(linter.lint(query)).toEqual([]);
    }
  });

  it('checks eval expressions and numeric head counts', () => {
    const diagnostics = linter.lint('source=logs | eval score = unknow_func(bytes) | head 0');
    expect(diagnostics.some((d) => d.code === 'PPL005')).toBe(true);
    expect(diagnostics.some((d) => d.code === 'PPL004' && d.message.includes('head'))).toBe(true);
    expect(diagnostics.some((d) => d.code === 'PPL008')).toBe(false);
    expect(linter.lint('source=logs | eval score = abs(bytes) | head 10').some((d) => d.code === 'PPL008')).toBe(false);
  });

  it('rejects recognized raw stages as unverified, without calling them invalid PPL', () => {
    const diagnostics = linter.lint("source=logs | grok message '%{IP:client_ip}'");
    expect(diagnostics).toContainEqual(expect.objectContaining({
      code: 'PPL008', severity: 'error',
      message: expect.stringContaining('Validation not implemented'),
    }));
    expect(linter.lint('source=logs | stat count()').some((d) => d.code === 'PPL008')).toBe(false);
    expect(new PplLinter({ rules: { PPL008: 'off' } }).lint("source=logs | grok message '%{IP:client_ip}'")).toEqual([]);
    expect(new PplLinter({ customCommands: ['trendline'] }).lint('source=logs | trendline count()').some((d) => d.code === 'PPL008')).toBe(true);
  });

  it('supports configurable severity levels and disabling rules (off)', () => {
    const customLinter = new PplLinter({
      rules: {
        PPL006: 'off',
        PPL005: 'info',
      },
    });

    const query = 'source=logs | sort bytes | where status = 200 | stats unknow_func(bytes)';
    const diagnostics = customLinter.lint(query);

    expect(diagnostics.some((d) => d.code === 'PPL006')).toBe(false);

    const ppl005 = diagnostics.find((d) => d.code === 'PPL005');
    expect(ppl005).toBeDefined();
    expect(ppl005?.severity).toBe('info');
  });

  it('PPL003: supports user-defined customCommands and typo matching', () => {
    const query = 'source=logs | trendline count()';
    const defaultDiags = linter.lint(query);
    const defaultPpl003 = defaultDiags.find((d) => d.code === 'PPL003');
    expect(defaultPpl003).toBeDefined();
    expect(defaultPpl003?.message).toContain("Unknown command 'trendline'");

    const customLinter = new PplLinter({
      customCommands: ['trendline', 'lookup'],
    });
    const customDiags = customLinter.lint(query);
    expect(customDiags.some((d) => d.code === 'PPL003')).toBe(false);

    // Typo matching with custom command
    const typoQuery = 'source=logs | trendlin count()';
    const typoDiags = customLinter.lint(typoQuery);
    const typoPpl003 = typoDiags.find((d) => d.code === 'PPL003');
    expect(typoPpl003).toBeDefined();
    expect(typoPpl003?.message).toContain("Did you mean 'trendline'?");
    expect(typoPpl003?.data?.suggestion).toBe('trendline');
  });

  it('PPL005: supports user-defined customFunctions and typo matching', () => {
    const query = 'source=logs | stats custom_score(bytes)';
    const defaultDiags = linter.lint(query);
    const defaultPpl005 = defaultDiags.find((d) => d.code === 'PPL005');
    expect(defaultPpl005).toBeDefined();
    expect(defaultPpl005?.message).toContain("Unknown function 'custom_score'");

    const customLinter = new PplLinter({
      customFunctions: ['custom_score', 'udf_hash'],
    });
    const customDiags = customLinter.lint(query);
    expect(customDiags.some((d) => d.code === 'PPL005')).toBe(false);

    // Typo matching with custom function
    const typoQuery = 'source=logs | stats custom_scor(bytes)';
    const typoDiags = customLinter.lint(typoQuery);
    const typoPpl005 = typoDiags.find((d) => d.code === 'PPL005');
    expect(typoPpl005).toBeDefined();
    expect(typoPpl005?.message).toContain("Did you mean 'custom_score'?");
    expect(typoPpl005?.data?.suggestion).toBe('custom_score');
  });
});

describe('OpenSearch version selection', () => {
  const query = 'source=logs | head 10';

  it('uses 3.5 as the baseline and warns for newer unverified versions', () => {
    expect(new PplLinter({ openSearchVersion: '3.5.0' }).lint(query)).toEqual([]);
    const diagnostics = new PplLinter({ openSearchVersion: '3.10' }).lint(query);
    expect(diagnostics).toContainEqual(expect.objectContaining({
      code: 'PPL009', severity: 'warning', message: expect.stringContaining('3.5 validation baseline'),
    }));
    expect(new PplLinter({ openSearchVersion: '3.4' }).lint(query)).toContainEqual(
      expect.objectContaining({ code: 'PPL010', severity: 'error' })
    );
    expect(new PplLinter({ openSearchVersion: 'latest' }).lint(query)).toContainEqual(
      expect.objectContaining({ code: 'PPL010', severity: 'error' })
    );
  });

  it('applies a reproduced compatibility exception only to its affected releases', () => {
    const ast = parsePpl(query);
    const exception = {
      id: 'test-compat',
      firstAffected: parseOpenSearchVersion('3.5')!,
      lastAffected: parseOpenSearchVersion('3.5.1')!,
      reproducer: query,
      reference: 'test fixture',
      check: (_ast: typeof ast, context: DefaultRuleContext) => context.report({
        code: 'TEST', message: 'Observed server rejection', severity: 'error', span: ast.source.span,
      }),
    };
    const affected = new DefaultRuleContext();
    applyCompatibilityExceptions(ast, affected, parseOpenSearchVersion('3.5.1')!, [exception]);
    expect(affected.diagnostics).toHaveLength(1);
    const unaffected = new DefaultRuleContext();
    applyCompatibilityExceptions(ast, unaffected, parseOpenSearchVersion('3.6')!, [exception]);
    expect(unaffected.diagnostics).toHaveLength(0);
  });
});

describe('Inline Suppression Directives', () => {
  const linter = new PplLinter();

  it('supports ppl-lint-disable-next-line, ppl-lint-disable-line, and block disable/enable', () => {
    const query = [
      'source=logs',
      '// ppl-lint-disable-next-line PPL003 -- custom experimental stage',
      '| custom_stage_one',
      '| custom_stage_two // ppl-lint-disable-line PPL003',
      '/* ppl-lint-disable PPL003, PPL006 */',
      '| stats count() by host',
      '| where count > 10',
      '| custom_stage_three',
      '/* ppl-lint-enable PPL003 */',
      '| custom_stage_four',
    ].join('\n');

    const diagnostics = linter.lint(query);
    expect(diagnostics.map((d) => ({ code: d.code, line: d.span.start.line }))).toEqual([
      { code: 'PPL003', line: 9 },
    ]);
  });

  it('supports # ppl-lint-disable-next-line comments and does not match directive text inside string literals', () => {
    const query = [
      'source=logs',
      '| where message != "// ppl-lint-disable-next-line PPL003"',
      '# ppl-lint-disable-next-line PPL003',
      '| custom_stage_ok',
      '| custom_stage_flagged',
    ].join('\n');

    const diagnostics = linter.lint(query);
    expect(diagnostics.map((d) => ({ code: d.code, line: d.span.start.line }))).toEqual([
      { code: 'PPL003', line: 4 },
    ]);
  });
});
