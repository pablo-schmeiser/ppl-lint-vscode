import {
  CoreDiagnostic,
  JoinStageNode,
  PipelineNode,
  PplLinterOptions,
} from '../types';
import { parsePpl } from './parser/parser';
import { defaultRuleRegistry, RuleRegistry } from './rules/registry';
import { DefaultRuleContext } from './rules/rule';
import { applyCompatibilityExceptions, BASELINE_VERSION, compareVersions, parseOpenSearchVersion } from './compatibility';
import { IndexTemplate } from './indexTemplates';
import { checkSchemaTypes } from './schemaTypeChecker';
import { filterSuppressedDiagnostics } from './suppression';

export class PplLinter {
  private readonly registry: RuleRegistry;

  constructor(
    private readonly options: PplLinterOptions = {},
    customRegistry?: RuleRegistry
  ) {
    this.registry = customRegistry || defaultRuleRegistry;
  }

  public lint(
    queryText: string,
    templates: readonly IndexTemplate[] = [],
    schemaEnabled: boolean = templates.length > 0
  ): CoreDiagnostic[] {
    const ast = parsePpl(queryText);
    return this.lintAst(ast, templates, queryText, schemaEnabled);
  }

  public lintAst(
    ast: PipelineNode,
    templates: readonly IndexTemplate[] = [],
    queryText: string = '',
    schemaEnabled: boolean = templates.length > 0
  ): CoreDiagnostic[] {
    const context = new DefaultRuleContext(this.options);
    const requested = this.options.openSearchVersion || '3.5';
    const version = parseOpenSearchVersion(requested);
    if (!version || compareVersions(version, BASELINE_VERSION) < 0) {
      context.report({
        code: 'PPL010',
        message: `Unsupported OpenSearch version '${requested}'. Select version 3.5 or later.`,
        severity: 'error',
        span: ast.source.span,
      });
      return context.diagnostics;
    }
    if (compareVersions(version, BASELINE_VERSION) > 0) {
      context.report({
        code: 'PPL009',
        message: `OpenSearch ${requested} is not verified; using the 3.5 validation baseline.`,
        severity: 'warning',
        span: ast.source.span,
      });
    }

    this.checkPipeline(ast, context);
    for (const diagnostic of checkSchemaTypes(
      queryText,
      ast,
      templates,
      schemaEnabled,
      this.options.includedIndexes
    )) context.report(diagnostic);

    applyCompatibilityExceptions(ast, context, version);

    return filterSuppressedDiagnostics(queryText, context.diagnostics);
  }

  private checkPipeline(ast: PipelineNode, context: DefaultRuleContext): void {
    for (const rule of this.registry.getAll()) rule.check(ast, context);
    for (const stage of ast.stages) {
      if (stage.type === 'JoinStage') {
        const dataset = (stage as JoinStageNode).dataset;
        if (dataset?.type === 'Pipeline') this.checkPipeline(dataset, context);
      }
    }
  }
}
