import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  completionCandidates,
  fromOsdDataView,
  parseIndexTemplates,
  PplLinter,
  queryHoverAt,
  registerYamlDocumentParser,
  resolveSource,
  StaticSchemaCatalogProvider,
} from '../../src/core/index';
import { parseYamlDocuments } from '../../src/schema/yamlTemplates';

async function listTsFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...await listTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Core package decoupling and browser purity', () => {
  it('ensures src/core contains zero Node, VS Code, or third-party runtime imports', async () => {
    const coreFiles = await listTsFiles(path.resolve('src/core'));
    expect(coreFiles.length).toBeGreaterThan(0);

    for (const filePath of coreFiles) {
      const content = await readFile(filePath, 'utf8');
      const imports = [...content.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const specifier of imports) {
        expect(
          specifier.startsWith('.'),
          `Non-relative import '${specifier}' found in ${path.relative(process.cwd(), filePath)}`
        ).toBe(true);
        expect(specifier).not.toMatch(/(?:^|\/)vscode(?:\/|$)/);
        expect(specifier).not.toMatch(/(?:^|\/)schema(?:\/|$)/);
        expect(specifier).not.toMatch(/(?:^|\/)extractors(?:\/|$)/);
      }
    }
  });

  it('ensures src/cli.ts does not import from src/vscode', async () => {
    const cliContent = await readFile(path.resolve('src/cli.ts'), 'utf8');
    const imports = [...cliContent.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const specifier of imports) {
      expect(specifier).not.toMatch(/\/vscode\b/);
    }
  });

  it('parses OpensearchIndexTemplate documents using the zero-dependency fallback parser', () => {
    registerYamlDocumentParser(undefined);
    try {
      const templates = parseIndexTemplates(`---
kind: OpensearchIndexTemplate
metadata:
  name: zero-dep-audit
spec:
  indexPatterns: ["audit-*"]
  template:
    aliases:
      audit-reader: {}
    mappings:
      properties:
        status: { type: integer }
        host:
          properties:
            name: { type: keyword }
`, 'zero-dep.yaml');

      expect(templates).toHaveLength(1);
      const fields = resolveSource(templates, 'audit-reader');
      expect(fields.get('status')?.pplTypes).toEqual(['int']);
      expect(fields.get('host.name')?.pplTypes).toEqual(['string']);
    } finally {
      registerYamlDocumentParser(parseYamlDocuments);
    }
  });

  it('adapts OpenSearch Dashboards DataView definitions for linting, completion, and hover', () => {
    const template = fromOsdDataView({
      id: 'osd-logs-view',
      title: 'otel-logs-*, app-logs-*',
      aliases: ['logs-current'],
      fields: [
        { name: '_id', type: 'string', esTypes: ['_id'] },
        { name: 'status_code', type: 'number', esTypes: ['integer'] },
        { name: 'service.name', type: 'string', esTypes: ['keyword'] },
        { name: '@timestamp', type: 'date', esTypes: ['date'] },
      ],
    });
    const provider = new StaticSchemaCatalogProvider([template]);
    const catalog = provider.getTemplates();

    const linter = new PplLinter();
    expect(linter.lint('source=otel-logs-2026 | where status_code >= 500 | stats count() by service.name', catalog)).toEqual([]);

    const mismatch = linter.lint('source=otel-logs-2026 | where status_code == "bad"', catalog);
    expect(mismatch.map((d) => d.code)).toContain('PPL014');

    const candidates = completionCandidates('source=logs-current | where ', 28, catalog);
    expect(candidates.some((c) => c.label === 'status_code' && c.kind === 'field')).toBe(true);
    expect(candidates.some((c) => c.label === '_id')).toBe(false);

    const hover = queryHoverAt('source=otel-logs-2026 | where status_code > 200', 33, catalog);
    expect(hover?.markdown).toContain('`int`');
  });
});
