import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { minimatch } from 'minimatch';
import { PplLinter } from './core/linter';
import {
  IndexTemplate,
  parseOpenSearchIndexMappings,
  parseOpenSearchIndexTemplates,
} from './core/indexTemplates';
import { defaultRuleRegistry } from './core/rules/registry';
import { isHostDiagnosticSuppressed, SuppressionMatcher } from './core/suppression';
import { extractQueries, resolveKeyPatterns } from './extractors/extractor';
import { positionToOffset } from './extractors/sourcemap';
import {
  OpenSearchFetchOptions,
  OpenSearchFetcher,
  openSearchIndexMappingUrl,
  openSearchIndexTemplateUrl,
  validateOpenSearchDomain,
} from './schema/openSearchClient';
import { findAbsoluteFiles } from './schema/templateFiles';
import { parseIndexTemplates } from './schema/yamlTemplates';
import {
  CliFailOnSeverity,
  CliOutputFormat,
  createDefaultPplConfig,
  DEFAULT_PPL_CONFIG_FILE,
  mergePplConfigFile,
  parsePplConfigFile,
  ResolvedPplConfigFile,
} from './projectConfig';
import { CoreDiagnostic, Position, PplLinterConfig } from './types';

type InputFormat = 'ppl' | 'yaml' | 'toml' | 'json' | 'ndjson';
type OutputFormat = CliOutputFormat;

interface CliOptions {
  queries: string[];
  paths: string[];
  corpusPaths: string[];
  templatePaths: string[];
  configPath?: string;
  saveOpenSearchCache?: string;
  openSearchUrl?: string;
  openSearchUsername?: string;
  templateNames: string[];
  mappingIndexes: string[];
  includedIndexes: string[];
  customCommands: string[];
  customFunctions: string[];
  openSearchVersion: string;
  inputFormat: InputFormat;
  outputFormat: OutputFormat;
  outputFile?: string;
  fix: boolean;
  fixDryRun: boolean;
  baselinePath?: string;
  updateBaseline: boolean;
  changedOnly: boolean;
  changedBaseRef: string;
  maxWarnings?: number;
  failOn: CliFailOnSeverity;
  quiet: boolean;
  explicitOptions: Set<string>;
  help: boolean;
}

export interface CliRuntime {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  stdin?: AsyncIterable<string | Uint8Array>;
  stdinIsTty?: boolean;
  env?: NodeJS.ProcessEnv;
  fetcher?: OpenSearchFetcher;
}

interface CliSource {
  label: string;
  filePath?: string;
  text: string;
  format: InputFormat;
  keyPath?: string;
  corpusId?: string;
  family?: string;
}

interface ProposedFileEdit {
  filePath: string;
  fileLabel: string;
  startOffset: number;
  endOffset: number;
  replacement: string;
  code: string;
}

interface CliLintResult {
  diagnostics: CliDiagnostic[];
  queryCount: number;
  proposedEdits: ProposedFileEdit[];
}

export interface CliDiagnostic {
  file: string;
  keyPath?: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: CoreDiagnostic['severity'];
  code: string;
  message: string;
  suggestion?: string;
  corpusId?: string;
  family?: string;
}

interface RemoteTemplateOptions {
  url: string;
  username?: string;
  password?: string;
  templateNames: string[];
  mappingIndexes: string[];
}

interface SavedOpenSearchMapping {
  selector: string;
  response: unknown;
}

const SOURCE_FORMATS = new Map<string, InputFormat>([
  ['.ppl', 'ppl'],
  ['.pplquery', 'ppl'],
  ['.query', 'ppl'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.toml', 'toml'],
  ['.json', 'json'],
  ['.ndjson', 'ndjson'],
]);
const TEMPLATE_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'out', 'coverage']);
const DEFAULT_FETCHER: OpenSearchFetcher = (url, options) => fetch(url, options);
const DEFAULT_CONFIG = createDefaultPplConfig();

const HELP_TEXT = `Usage: ppl-lint [options] [file-or-directory ...]

Lint PPL queries from files, folders, stdin, a corpus, or --query text.
Requires Node.js 18 or newer. Folders are scanned recursively; .git,
node_modules, dist, out, and coverage are skipped.

Input:
  file-or-directory ...         Read .ppl, .pplquery, .query, .yaml, .yml,
                                .toml, and .json files. Structured files use
                                the default embedded-query key patterns.
  --query <text>                Lint a PPL query directly (repeatable)
  --corpus <path>               Lint results[].query from corpus JSON; accepts
                                one file or a directory of corpus files
  -                             Read one input from stdin
  --stdin-format <format>       stdin format: ppl, yaml, toml, or json (default: ${DEFAULT_CONFIG.cli.stdinFormat})

Templates and OpenSearch:
  --config <path>               Config file (default: ${DEFAULT_PPL_CONFIG_FILE} in the current directory)
  --template <path>             Local YAML/JSON template file or directory (repeatable)
  --opensearch-url <url>        Fetch templates and mappings from OpenSearch
  --opensearch-username <name>  Basic-auth username
  --opensearch-template <name>  Template name/pattern (repeatable; default: all)
  --mapping-index <pattern>     Fetch live mappings for an index pattern (repeatable)
  --save-opensearch-cache <dir> Save fetched templates and mappings for reuse
  With no query, file, or explicit stdin input, this performs a fetch-only run.
  PPL_OPENSEARCH_URL            Alternative to --opensearch-url
  PPL_OPENSEARCH_USERNAME       Alternative to --opensearch-username
  PPL_OPENSEARCH_PASSWORD       Basic-auth password; environment only

Lint settings:
  --opensearch-version <version> Target version (default: ${DEFAULT_CONFIG.pplLinter.openSearchVersion})
  --include-index <pattern>      Limit schema checks (repeatable; default: all)
  --custom-command <name>        Recognize an additional command (repeatable)
  --custom-function <name>       Recognize an additional function (repeatable)
  --format <format>              text, json, sarif, github, or junit (default: ${DEFAULT_CONFIG.cli.outputFormat})
  --output-file <path>           Write formatted report to a file in addition to stdout
  --fix                          Apply safe automated fixes in-place
  --fix-dry-run                  Preview safe automated fixes without modifying files
  --baseline <path>              Ignore existing diagnostics recorded in a baseline file
  --update-baseline              Write current diagnostics to the baseline file and exit 0
  --changed-only [<git-ref>]     Lint only files changed relative to <git-ref> (default: HEAD)
  --max-warnings <n>             Fail if warning count exceeds <n>
  --fail-on <severity>           Severity threshold for non-zero exit: error, warning, or info
  --quiet                        Report errors only, hiding warnings and info
  -h, --help                     Show this help

Output:
  text  One diagnostic per line, followed by a query and severity summary.
        A clean run reports that no diagnostics were found.
  json  A JSON array of diagnostics on stdout. An empty array means no findings.
        Locations are 1-based; records include file, line, column, severity,
        code, and message. Corpus results also include corpusId and family.

Exit status: 0 means no errors (warnings are allowed), 1 means lint errors,
and 2 means invalid input, file, or OpenSearch configuration/request.
`;

const OPTIONS_WITH_VALUES = new Set([
  '--config', '--query', '--corpus', '--stdin-format', '--template', '--save-opensearch-cache',
  '--opensearch-url', '--opensearch-username', '--opensearch-template', '--mapping-index',
  '--include-index', '--custom-command', '--custom-function', '--opensearch-version', '--format',
  '--output-file', '--baseline', '--max-warnings', '--fail-on',
]);
const BOOLEAN_FLAGS = new Set(['--fix', '--fix-dry-run', '--update-baseline', '--changed-only', '--quiet']);

function findConfigPath(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') return undefined;
    if (argument === '--config') return args[index + 1];
    if (OPTIONS_WITH_VALUES.has(argument)) index++;
  }
  return undefined;
}

function hasExplicitInputArgs(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') return index < args.length - 1;
    if (argument === '-' || argument === '--query' || argument === '--corpus') return true;
    if (argument === '--changed-only') {
      const next = args[index + 1];
      if (next && !next.startsWith('-') && !existsSync(path.resolve(next))) {
        index++;
      }
      continue;
    }
    if (argument.startsWith('--changed-only=')) continue;
    if (argument.startsWith('-')) {
      if (OPTIONS_WITH_VALUES.has(argument)) index++;
      continue;
    }
    return true;
  }
  return false;
}

function configRelativePath(value: string, configDirectory: string): string {
  return path.isAbsolute(value) ? value : path.resolve(configDirectory, value);
}

function parseArgs(
  args: readonly string[],
  projectConfig: ResolvedPplConfigFile = createDefaultPplConfig(),
  configDirectory = process.cwd()
): CliOptions {
  const hasCliInputs = hasExplicitInputArgs(args);
  const config = projectConfig.pplLinter;
  const cliConfig = projectConfig.cli;
  const options: CliOptions = {
    queries: hasCliInputs ? [] : [...cliConfig.queries],
    paths: hasCliInputs ? [] : cliConfig.inputs.map((input) => configRelativePath(input, configDirectory)),
    corpusPaths: hasCliInputs ? [] : cliConfig.corpusPaths.map((input) => configRelativePath(input, configDirectory)),
    templatePaths: [
      ...cliConfig.templatePaths.map((input) => configRelativePath(input, configDirectory)),
      ...(config.indexTemplateGlob ? [configRelativePath(config.indexTemplateGlob, configDirectory)] : []),
    ],
    configPath: findConfigPath(args),
    saveOpenSearchCache: cliConfig.saveOpenSearchCache
      ? configRelativePath(cliConfig.saveOpenSearchCache, configDirectory)
      : undefined,
    openSearchUrl: config.openSearchUrl,
    openSearchUsername: config.openSearchUsername,
    templateNames: [],
    mappingIndexes: [...config.openSearchMappingIndexes],
    includedIndexes: [...config.includedIndexes],
    customCommands: [...config.customCommands],
    customFunctions: [...config.customFunctions],
    openSearchVersion: config.openSearchVersion,
    inputFormat: cliConfig.stdinFormat,
    outputFormat: cliConfig.outputFormat,
    outputFile: cliConfig.outputFile ? configRelativePath(cliConfig.outputFile, configDirectory) : undefined,
    fix: false,
    fixDryRun: false,
    baselinePath: cliConfig.baseline ? configRelativePath(cliConfig.baseline, configDirectory) : undefined,
    updateBaseline: false,
    changedOnly: false,
    changedBaseRef: 'HEAD',
    maxWarnings: cliConfig.maxWarnings,
    failOn: cliConfig.failOn ?? 'error',
    quiet: cliConfig.quiet ?? false,
    explicitOptions: new Set<string>(),
    help: args.includes('--help') || args.includes('-h'),
  };
  options.templateNames = [...config.openSearchTemplateNames];
  if (options.help) return options;

  let parsePaths = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (parsePaths || argument === '-' || !argument.startsWith('-')) {
      options.paths.push(argument);
      continue;
    }
    if (argument === '--') {
      parsePaths = true;
      continue;
    }
    if (argument.startsWith('--changed-only=')) {
      options.changedOnly = true;
      options.changedBaseRef = argument.slice('--changed-only='.length) || 'HEAD';
      options.explicitOptions.add('--changed-only');
      continue;
    }
    if (BOOLEAN_FLAGS.has(argument)) {
      options.explicitOptions.add(argument);
      if (argument === '--fix') options.fix = true;
      else if (argument === '--fix-dry-run') options.fixDryRun = true;
      else if (argument === '--update-baseline') options.updateBaseline = true;
      else if (argument === '--quiet') options.quiet = true;
      else if (argument === '--changed-only') {
        options.changedOnly = true;
        const next = args[index + 1];
        if (next && !next.startsWith('-') && !existsSync(path.resolve(next))) {
          options.changedBaseRef = next;
          index++;
        }
      }
      continue;
    }

    const value = args[index + 1];
    if (value === undefined) throw new Error(`Option '${argument}' requires a value.`);
    index++;
    switch (argument) {
      case '--config': options.configPath = value; options.explicitOptions.add(argument); break;
      case '--query': options.queries.push(value); options.explicitOptions.add(argument); break;
      case '--corpus': options.corpusPaths.push(value); options.explicitOptions.add(argument); break;
      case '--stdin-format':
        if (!isInputFormat(value)) throw new Error(`Unsupported stdin format '${value}'.`);
        options.inputFormat = value;
        options.explicitOptions.add(argument);
        break;
      case '--template': options.templatePaths.push(value); options.explicitOptions.add(argument); break;
      case '--save-opensearch-cache':
        if (!value.trim()) throw new Error('--save-opensearch-cache requires a directory.');
        options.saveOpenSearchCache = value;
        options.explicitOptions.add(argument);
        break;
      case '--opensearch-url': options.openSearchUrl = value; options.explicitOptions.add(argument); break;
      case '--opensearch-username': options.openSearchUsername = value; options.explicitOptions.add(argument); break;
      case '--opensearch-template':
        if (!options.explicitOptions.has(argument)) options.templateNames = [];
        options.templateNames.push(value);
        options.explicitOptions.add(argument);
        break;
      case '--mapping-index':
        if (!options.explicitOptions.has(argument)) options.mappingIndexes = [];
        options.mappingIndexes.push(value);
        options.explicitOptions.add(argument);
        break;
      case '--include-index':
        if (!options.explicitOptions.has(argument)) options.includedIndexes = [];
        options.includedIndexes.push(value);
        options.explicitOptions.add(argument);
        break;
      case '--custom-command':
        if (!options.explicitOptions.has(argument)) options.customCommands = [];
        options.customCommands.push(value);
        options.explicitOptions.add(argument);
        break;
      case '--custom-function':
        if (!options.explicitOptions.has(argument)) options.customFunctions = [];
        options.customFunctions.push(value);
        options.explicitOptions.add(argument);
        break;
      case '--opensearch-version': options.openSearchVersion = value; options.explicitOptions.add(argument); break;
      case '--format':
        if (!isOutputFormat(value)) throw new Error(`Unsupported output format '${value}'.`);
        options.outputFormat = value;
        options.explicitOptions.add(argument);
        break;
      case '--output-file':
        if (!value.trim()) throw new Error('--output-file requires a file path.');
        options.outputFile = value;
        options.explicitOptions.add(argument);
        break;
      case '--baseline':
        if (!value.trim()) throw new Error('--baseline requires a file path.');
        options.baselinePath = value;
        options.explicitOptions.add(argument);
        break;
      case '--max-warnings': {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error('--max-warnings requires a non-negative integer.');
        }
        options.maxWarnings = parsed;
        options.explicitOptions.add(argument);
        break;
      }
      case '--fail-on':
        if (value !== 'error' && value !== 'warning' && value !== 'info') {
          throw new Error(`Unsupported --fail-on severity '${value}'. Use error, warning, or info.`);
        }
        options.failOn = value;
        options.explicitOptions.add(argument);
        break;
      default: throw new Error(`Unknown option '${argument}'.`);
    }
  }
  return options;
}

function isOutputFormat(value: string): value is OutputFormat {
  return (
    value === 'text' ||
    value === 'json' ||
    value === 'sarif' ||
    value === 'github' ||
    value === 'junit'
  );
}

function isInputFormat(value: string): value is InputFormat {
  return (
    value === 'ppl' ||
    value === 'yaml' ||
    value === 'toml' ||
    value === 'json' ||
    value === 'ndjson'
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function resolveRemoteOptions(options: CliOptions, env: NodeJS.ProcessEnv): RemoteTemplateOptions | undefined {
  const url = options.explicitOptions.has('--opensearch-url')
    ? options.openSearchUrl
    : env.PPL_OPENSEARCH_URL ?? options.openSearchUrl;
  const username = options.explicitOptions.has('--opensearch-username')
    ? options.openSearchUsername
    : env.PPL_OPENSEARCH_USERNAME ?? options.openSearchUsername;
  const password = env.PPL_OPENSEARCH_PASSWORD;
  const hasRemoteSelection = options.templateNames.length > 0 || options.mappingIndexes.length > 0;

  if (!url) {
    if (options.saveOpenSearchCache) {
      throw new Error('Saving an OpenSearch cache requires --opensearch-url or PPL_OPENSEARCH_URL.');
    }
    if (hasRemoteSelection) throw new Error('Remote template or mapping options require --opensearch-url.');
    return undefined;
  }

  const validationError = validateOpenSearchDomain(url);
  if (validationError) throw new Error(validationError);
  if (username && !password) throw new Error('Set PPL_OPENSEARCH_PASSWORD when using --opensearch-username.');
  if (password && !username) throw new Error('Set --opensearch-username or PPL_OPENSEARCH_USERNAME when using PPL_OPENSEARCH_PASSWORD.');

  return {
    url,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    templateNames: options.templateNames,
    mappingIndexes: options.mappingIndexes,
  };
}

async function readStream(stream: AsyncIterable<string | Uint8Array>): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
  }
  return chunks.join('');
}

async function collectFiles(input: string, extensions: ReadonlySet<string>, description: string): Promise<string[]> {
  const absolutePath = path.resolve(input);
  let details;
  try {
    details = await stat(absolutePath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not access ${description} '${input}': ${reason}`);
  }

  if (details.isFile()) {
    const extension = path.extname(absolutePath).toLowerCase();
    if (!extensions.has(extension)) {
      throw new Error(`Unsupported ${description} file type '${extension || path.basename(absolutePath)}'.`);
    }
    return [absolutePath];
  }
  if (!details.isDirectory()) throw new Error(`'${input}' is not a file or directory.`);

  const matches: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await visit(entryPath);
      } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        matches.push(entryPath);
      }
    }
  }
  await visit(absolutePath);
  return matches.sort();
}

async function collectTemplateFiles(input: string): Promise<string[]> {
  if (input.includes('*') || input.includes('?') || input.includes('{') || input.includes('[')) {
    return (await findAbsoluteFiles(path.resolve(input)))
      .filter((filePath) => TEMPLATE_EXTENSIONS.has(path.extname(filePath).toLowerCase()));
  }
  return collectFiles(input, TEMPLATE_EXTENSIONS, 'template');
}

function displayPath(filePath: string): string {
  return path.relative(process.cwd(), filePath) || path.basename(filePath);
}

async function readCorpusSources(corpusPaths: string[]): Promise<CliSource[]> {
  const sources: CliSource[] = [];
  for (const corpusPath of corpusPaths) {
    const files = await collectFiles(corpusPath, new Set(['.json']), 'corpus');
    for (const filePath of files) {
      let corpus: unknown;
      try {
        corpus = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not parse corpus file '${filePath}': ${reason}`);
      }
      if (!isRecord(corpus) || !Array.isArray(corpus.results)) {
        throw new Error(`Corpus file '${filePath}' must contain a results array.`);
      }

      for (const [index, result] of corpus.results.entries()) {
        if (!isRecord(result) || typeof result.query !== 'string') {
          throw new Error(`Corpus record results[${index}] in '${filePath}' must contain a query string.`);
        }
        sources.push({
          label: displayPath(filePath),
          filePath,
          text: result.query,
          format: 'ppl',
          keyPath: `results.${index}.query`,
          ...(typeof result.id === 'string' ? { corpusId: result.id } : {}),
          ...(typeof result.family === 'string' ? { family: result.family } : {}),
        });
      }
    }
  }
  return sources;
}

function resolveGitChangedFiles(baseRef: string, cwd: string): Set<string> {
  try {
    const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const diffOut = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', baseRef], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const untrackedOut = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const files = new Set<string>();
    for (const line of `${diffOut}\n${untrackedOut}`.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        files.add(path.resolve(repoRoot, trimmed));
      }
    }
    return files;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to resolve changed files from git (ref '${baseRef}'): ${reason}`);
  }
}

async function readInputSources(
  options: CliOptions,
  runtime: CliRuntime,
  stdinImplicit: boolean,
  standaloneExtensions: readonly string[],
  cwd: string = process.cwd()
): Promise<CliSource[]> {
  const sourceFormats = new Map(SOURCE_FORMATS);
  for (const extension of standaloneExtensions) {
    const normalized = extension.startsWith('.') ? extension : `.${extension}`;
    sourceFormats.set(normalized.toLowerCase(), 'ppl');
  }
  const changedFileSet = options.changedOnly ? resolveGitChangedFiles(options.changedBaseRef, cwd) : undefined;
  const sources: CliSource[] = options.queries.map((text, index) => ({
    label: `<query ${index + 1}>`,
    text,
    format: 'ppl',
  }));
  sources.push(...await readCorpusSources(options.corpusPaths));

  let inputPaths = stdinImplicit ? ['-', ...options.paths] : [...options.paths];
  if (options.changedOnly && inputPaths.length === 0 && changedFileSet) {
    inputPaths = [...changedFileSet].filter(
      (filePath) => existsSync(filePath) && sourceFormats.has(path.extname(filePath).toLowerCase())
    );
  }
  let stdinRead = false;

  for (const input of inputPaths) {
    if (input === '-') {
      if (stdinRead) throw new Error('Stdin may only be specified once.');
      if (!runtime.stdin) throw new Error('No stdin stream is available.');
      sources.push({ label: '<stdin>', text: await readStream(runtime.stdin), format: options.inputFormat });
      stdinRead = true;
      continue;
    }

    const files = await collectFiles(input, new Set(sourceFormats.keys()), 'input');
    for (const filePath of files) {
      if (changedFileSet && !changedFileSet.has(path.resolve(filePath))) continue;
      const text = await readFile(filePath, 'utf8');
      const format = sourceFormats.get(path.extname(filePath).toLowerCase());
      if (!format) continue;
      sources.push({ label: displayPath(filePath), filePath, text, format });
    }
  }
  return sources;
}

async function loadLocalTemplates(templatePaths: string[]): Promise<IndexTemplate[]> {
  const templates: IndexTemplate[] = [];
  for (const templatePath of templatePaths) {
    const files = await collectTemplateFiles(templatePath);
    for (const filePath of files) {
      const text = await readFile(filePath, 'utf8');
      const parsed = parseIndexTemplates(text, filePath);
      if (parsed.length > 0) {
        templates.push(...parsed);
        continue;
      }
      if (path.extname(filePath).toLowerCase() === '.json') {
        try {
          const response = JSON.parse(text) as unknown;
          const savedTemplates = parseSavedOpenSearchCache(response);
          templates.push(...(savedTemplates ?? parseOpenSearchIndexTemplates(response)));
        } catch {
          // Invalid or non-template JSON files do not contribute schema data.
        }
      }
    }
  }
  return templates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSavedOpenSearchCache(value: unknown): IndexTemplate[] | undefined {
  if (!isRecord(value) || value.format !== 'ppl-lint-opensearch-cache' || value.version !== 1) {
    return undefined;
  }

  const templates = parseOpenSearchIndexTemplates(value.indexTemplates);
  if (!Array.isArray(value.mappings)) return templates;
  for (const mapping of value.mappings) {
    if (!isRecord(mapping) || typeof mapping.selector !== 'string') continue;
    templates.push(...parseOpenSearchIndexMappings(mapping.response, mapping.selector));
  }
  return templates;
}

async function writeOpenSearchCache(
  directory: string,
  indexTemplates: unknown,
  mappings: SavedOpenSearchMapping[]
): Promise<void> {
  const cacheDirectory = path.resolve(directory);
  await mkdir(cacheDirectory, { recursive: true });
  const cache = {
    format: 'ppl-lint-opensearch-cache',
    version: 1,
    indexTemplates,
    mappings,
  };
  await writeFile(
    path.join(cacheDirectory, 'ppl-lint-opensearch-cache.json'),
    `${JSON.stringify(cache, null, 2)}\n`,
    'utf8'
  );
}

async function fetchRemoteTemplates(
  remote: RemoteTemplateOptions,
  fetcher: OpenSearchFetcher,
  stderr: (text: string) => void,
  saveCacheDirectory?: string
): Promise<IndexTemplate[]> {
  const headers: Record<string, string> = {};
  if (remote.username && remote.password) {
    headers.Authorization = `Basic ${Buffer.from(`${remote.username}:${remote.password}`, 'utf8').toString('base64')}`;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const mappingResponses: SavedOpenSearchMapping[] = [];
  const requestOptions: OpenSearchFetchOptions = {
    headers,
    signal: controller.signal,
    redirect: 'error',
  };

  try {
    let templateResponse: unknown = { index_templates: [] };
    try {
      const names: Array<string | undefined> = remote.templateNames.length > 0
        ? remote.templateNames
        : [undefined];
      const templatesByName = new Map<string, unknown>();
      for (const name of names) {
        const response = await fetcher(openSearchIndexTemplateUrl(remote.url, name), requestOptions);
        if (!response.ok) {
          throw new Error(`OpenSearch returned HTTP ${response.status} for the index-template request${name ? ` '${name}'` : ''}.`);
        }
        const body = await response.json();
        if (!isRecord(body) || !Array.isArray(body.index_templates)) {
          throw new Error('OpenSearch response did not contain an index_templates array.');
        }
        for (const template of body.index_templates) {
          if (!isRecord(template)) continue;
          const name = typeof template.name === 'string' ? template.name : JSON.stringify(template);
          templatesByName.set(name, template);
        }
      }
      templateResponse = { index_templates: [...templatesByName.values()] };
    } catch (error) {
      if (remote.mappingIndexes.length === 0) throw error;
      const message = error instanceof Error ? error.message : 'Could not fetch index templates.';
      stderr(`warning: ${message} Continuing with live mappings.\n`);
    }

    const templates = parseOpenSearchIndexTemplates(templateResponse);
    for (const pattern of remote.mappingIndexes) {
      const response = await fetcher(openSearchIndexMappingUrl(remote.url, pattern), requestOptions);
      if (!response.ok) {
        throw new Error(`OpenSearch returned HTTP ${response.status} for mapping pattern '${pattern}'.`);
      }
      const body = await response.json();
      if (!isRecord(body)) throw new Error(`OpenSearch returned an invalid mapping response for '${pattern}'.`);
      mappingResponses.push({ selector: pattern, response: body });
      templates.push(...parseOpenSearchIndexMappings(body, pattern));
    }
    if (saveCacheDirectory) {
      await writeOpenSearchCache(saveCacheDirectory, templateResponse, mappingResponses);
    }
    return templates;
  } finally {
    clearTimeout(timeout);
  }
}

function makeDiagnostic(
  file: string,
  keyPath: string | undefined,
  diagnostic: CoreDiagnostic,
  start: Position,
  end: Position,
  corpusMetadata?: Pick<CliSource, 'corpusId' | 'family'>,
  suggestion?: string
): CliDiagnostic {
  return {
    file,
    ...(keyPath ? { keyPath } : {}),
    line: start.line + 1,
    column: start.col + 1,
    endLine: end.line + 1,
    endColumn: end.col + 1,
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    ...(suggestion ? { suggestion } : {}),
    ...(corpusMetadata?.corpusId ? { corpusId: corpusMetadata.corpusId } : {}),
    ...(corpusMetadata?.family ? { family: corpusMetadata.family } : {}),
  };
}

function lintSources(
  sources: CliSource[],
  linter: PplLinter,
  templates: IndexTemplate[],
  schemaEnabled: boolean,
  config: PplLinterConfig
): CliLintResult {
  const diagnostics: CliDiagnostic[] = [];
  const proposedEdits: ProposedFileEdit[] = [];
  let queryCount = 0;
  const embeddedRules = config.embedded;

  for (const source of sources) {
    if (source.format === 'ppl') {
      queryCount++;
      for (const diagnostic of linter.lint(source.text, templates, schemaEnabled)) {
        const suggestion = diagnostic.data?.suggestion;
        if (suggestion && source.filePath && !source.keyPath) {
          const replaceSpan = diagnostic.data?.replaceSpan ?? diagnostic.span;
          const startOffset =
            replaceSpan.start.offset ?? positionToOffset(source.text, replaceSpan.start);
          const endOffset =
            replaceSpan.end.offset ?? positionToOffset(source.text, replaceSpan.end);
          if (startOffset !== undefined && endOffset !== undefined && startOffset <= endOffset) {
            proposedEdits.push({
              filePath: source.filePath,
              fileLabel: source.label,
              startOffset,
              endOffset,
              replacement: suggestion,
              code: diagnostic.code,
            });
          }
        }
        diagnostics.push(makeDiagnostic(
          source.label,
          source.keyPath,
          diagnostic,
          diagnostic.span.start,
          diagnostic.span.end,
          source,
          suggestion
        ));
      }
      continue;
    }

    const rule = embeddedRules.find((candidate) => candidate.format === source.format &&
      (!source.filePath || minimatch(source.filePath, candidate.filePattern, { dot: true, matchBase: true })));
    if (!rule) continue;
    const patterns = resolveKeyPatterns(rule.keyPatterns, {
      additional: config.additionalKeyPatterns,
      exclude: config.excludeKeyPatterns,
      overrideDefaults: config.overrideDefaultKeyPatterns,
    });
    const queries = extractQueries(source.text, source.format, patterns, rule.heuristicDetection);
    const hostSuppression = /ppl-lint-(?:disable|enable)/i.test(source.text)
      ? new SuppressionMatcher(source.text)
      : undefined;
    queryCount += queries.length;
    for (const query of queries) {
      for (const diagnostic of linter.lint(query.rawText, templates, schemaEnabled)) {
        const hostRange = query.sourceMap.translate(diagnostic.span);
        if (!hostRange) continue;
        if (isHostDiagnosticSuppressed(hostSuppression, query.sourceMap, diagnostic, hostRange.start.line)) {
          continue;
        }
        const rawSuggestion = diagnostic.data?.suggestion;
        const replaceSpan = diagnostic.data?.replaceSpan ?? diagnostic.span;
        const formattedSuggestion = rawSuggestion
          ? (query.sourceMap.formatReplacement
              ? query.sourceMap.formatReplacement(replaceSpan, rawSuggestion)
              : rawSuggestion)
          : undefined;
        if (formattedSuggestion !== undefined && source.filePath) {
          const replaceHostRange = query.sourceMap.translate(replaceSpan);
          if (replaceHostRange) {
            const startOffset = positionToOffset(source.text, replaceHostRange.start);
            const endOffset = positionToOffset(source.text, replaceHostRange.end);
            if (startOffset !== undefined && endOffset !== undefined && startOffset <= endOffset) {
              proposedEdits.push({
                filePath: source.filePath,
                fileLabel: source.label,
                startOffset,
                endOffset,
                replacement: formattedSuggestion,
                code: diagnostic.code,
              });
            }
          }
        }
        diagnostics.push(makeDiagnostic(
          source.label,
          query.keyPath,
          diagnostic,
          { ...hostRange.start, offset: 0 },
          { ...hostRange.end, offset: 0 },
          undefined,
          formattedSuggestion
        ));
      }
    }
  }
  return { diagnostics, queryCount, proposedEdits };
}

async function applyProposedEdits(
  sources: CliSource[],
  proposedEdits: readonly ProposedFileEdit[],
  dryRun: boolean
): Promise<number> {
  if (proposedEdits.length === 0) return 0;
  const editsByFile = new Map<string, ProposedFileEdit[]>();
  for (const edit of proposedEdits) {
    let list = editsByFile.get(edit.filePath);
    if (!list) {
      list = [];
      editsByFile.set(edit.filePath, list);
    }
    list.push(edit);
  }

  let appliedCount = 0;
  for (const [filePath, edits] of editsByFile.entries()) {
    const source = sources.find((s) => s.filePath === filePath && !s.keyPath);
    if (!source) continue;
    const sorted = [...edits].sort((a, b) => b.startOffset - a.startOffset);
    let updatedText = source.text;
    let lastStart = Infinity;
    for (const edit of sorted) {
      if (edit.endOffset > lastStart) continue; // skip overlapping edits
      updatedText =
        updatedText.slice(0, edit.startOffset) +
        edit.replacement +
        updatedText.slice(edit.endOffset);
      lastStart = edit.startOffset;
      appliedCount++;
    }
    if (!dryRun && updatedText !== source.text) {
      await writeFile(filePath, updatedText, 'utf8');
      source.text = updatedText;
    }
  }
  return appliedCount;
}

interface BaselineEntry {
  file: string;
  keyPath?: string;
  code: string;
  message: string;
  fingerprint: string;
}

interface BaselineDocument {
  format: 'ppl-lint-baseline';
  version: 1;
  entries: BaselineEntry[];
}

function diagnosticFingerprint(diagnostic: Pick<CliDiagnostic, 'file' | 'keyPath' | 'code' | 'message'>): string {
  const normalizedFile = diagnostic.file.replace(/\\/g, '/');
  const payload = `${normalizedFile}|${diagnostic.keyPath ?? ''}|${diagnostic.code}|${diagnostic.message}`;
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

async function writeBaselineFile(baselinePath: string, diagnostics: readonly CliDiagnostic[]): Promise<void> {
  const seen = new Set<string>();
  const entries: BaselineEntry[] = [];
  for (const d of diagnostics) {
    const fingerprint = diagnosticFingerprint(d);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    entries.push({
      file: d.file.replace(/\\/g, '/'),
      ...(d.keyPath ? { keyPath: d.keyPath } : {}),
      code: d.code,
      message: d.message,
      fingerprint,
    });
  }
  entries.sort((a, b) =>
    a.file.localeCompare(b.file) ||
    (a.keyPath ?? '').localeCompare(b.keyPath ?? '') ||
    a.code.localeCompare(b.code) ||
    a.fingerprint.localeCompare(b.fingerprint)
  );
  const doc: BaselineDocument = {
    format: 'ppl-lint-baseline',
    version: 1,
    entries,
  };
  const resolved = path.resolve(baselinePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

async function filterWithBaseline(
  baselinePath: string,
  diagnostics: readonly CliDiagnostic[]
): Promise<CliDiagnostic[]> {
  let raw: string;
  try {
    raw = await readFile(path.resolve(baselinePath), 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      throw new Error(`Baseline file '${baselinePath}' does not exist. Use --update-baseline to create it.`);
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed) || parsed.format !== 'ppl-lint-baseline' || !Array.isArray(parsed.entries)) {
    throw new Error(`Invalid baseline file '${baselinePath}'.`);
  }
  const fingerprints = new Set<string>();
  for (const entry of parsed.entries) {
    if (isRecord(entry) && typeof entry.fingerprint === 'string') {
      fingerprints.add(entry.fingerprint);
    }
  }
  return diagnostics.filter((d) => !fingerprints.has(diagnosticFingerprint(d)));
}

const SCHEMA_RULE_METADATA: Record<string, { name: string; description: string }> = {
  PPL009: {
    name: 'UnverifiedOpenSearchVersion',
    description: 'Warns when the configured OpenSearch version is newer than the verified baseline.',
  },
  PPL010: {
    name: 'UnsupportedOpenSearchVersion',
    description: 'Flags OpenSearch versions older than the minimum supported 3.5 baseline.',
  },
  PPL011: {
    name: 'UnresolvedSourceIndex',
    description: 'Flags source or lookup indexes that do not match configured index templates or includedIndexes.',
  },
  PPL012: {
    name: 'UndeclaredField',
    description: 'Flags field references that are not declared in matching index templates.',
  },
  PPL013: {
    name: 'ConflictingFieldTypes',
    description: 'Flags fields that have conflicting PPL types across matching index templates.',
  },
  PPL014: {
    name: 'TypeMismatch',
    description: 'Flags incompatible operand types, invalid function argument types, or unsupported CAST conversions.',
  },
  PPL015: {
    name: 'ImplicitNumericCoercion',
    description: 'Warns when a string field is implicitly coerced to a number at runtime.',
  },
};

function formatSarif(diagnostics: readonly CliDiagnostic[]): string {
  const rulesById = new Map<string, { id: string; name: string; shortDescription: { text: string } }>();
  for (const rule of defaultRuleRegistry.getAll()) {
    rulesById.set(rule.id, {
      id: rule.id,
      name: rule.name,
      shortDescription: { text: rule.description },
    });
  }
  for (const [id, meta] of Object.entries(SCHEMA_RULE_METADATA)) {
    rulesById.set(id, {
      id,
      name: meta.name,
      shortDescription: { text: meta.description },
    });
  }

  const results = diagnostics.map((d) => ({
    ruleId: d.code,
    level: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'note',
    message: { text: d.message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: d.file.replace(/\\/g, '/') },
          region: {
            startLine: d.line,
            startColumn: d.column,
            endLine: d.endLine,
            endColumn: d.endColumn,
          },
        },
        ...(d.keyPath ? { logicalLocations: [{ name: d.keyPath, kind: 'property' }] } : {}),
      },
    ],
  }));

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'ppl-lint',
            informationUri: 'https://github.com/opensearch-project/ppl-lint-vscode',
            rules: [...rulesById.values()],
          },
        },
        results,
      },
    ],
  };
  return `${JSON.stringify(sarif, null, 2)}\n`;
}

function escapeGithubCommandData(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function formatGithub(diagnostics: readonly CliDiagnostic[]): string {
  if (diagnostics.length === 0) return '';
  return (
    diagnostics
      .map((d) => {
        const command = d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'notice';
        const title = d.keyPath ? `${d.code} (${d.keyPath})` : d.code;
        return `::${command} file=${d.file},line=${d.line},col=${d.column},endLine=${d.endLine},endColumn=${d.endColumn},title=${title}::${escapeGithubCommandData(d.message)}`;
      })
      .join('\n') + '\n'
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatJunit(diagnostics: readonly CliDiagnostic[], queryCount: number): string {
  const byFile = new Map<string, CliDiagnostic[]>();
  for (const d of diagnostics) {
    let list = byFile.get(d.file);
    if (!list) {
      list = [];
      byFile.set(d.file, list);
    }
    list.push(d);
  }
  const totalTests = Math.max(queryCount, byFile.size, 1);
  const failureCount = diagnostics.length;
  const testcases: string[] = [];

  if (byFile.size === 0) {
    testcases.push('    <testcase name="ppl-lint" classname="ppl-lint" />');
  } else {
    for (const [file, items] of byFile.entries()) {
      const failures = items
        .map(
          (d) =>
            `      <failure type="${escapeXml(d.code)}" message="${escapeXml(d.message)}">${escapeXml(`${d.file}${d.keyPath ? ` [${d.keyPath}]` : ''}:${d.line}:${d.column} (${d.severity})`)}</failure>`
        )
        .join('\n');
      testcases.push(
        `    <testcase name="${escapeXml(file)}" classname="ppl-lint">\n${failures}\n    </testcase>`
      );
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="ppl-lint" tests="${totalTests}" failures="${failureCount}">`,
    `  <testsuite name="ppl-lint" tests="${totalTests}" failures="${failureCount}">`,
    ...testcases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

function formatDiagnostics(
  diagnostics: CliDiagnostic[],
  format: OutputFormat,
  queryCount = 0
): string {
  if (format === 'json') return `${JSON.stringify(diagnostics, null, 2)}\n`;
  if (format === 'sarif') return formatSarif(diagnostics);
  if (format === 'github') return formatGithub(diagnostics);
  if (format === 'junit') return formatJunit(diagnostics, queryCount);
  return diagnostics.map((diagnostic) => {
    const context = [
      diagnostic.keyPath,
      diagnostic.corpusId ? `id=${diagnostic.corpusId}` : undefined,
      diagnostic.family ? `family=${diagnostic.family}` : undefined,
    ].filter((item): item is string => item !== undefined);
    const keyPath = context.length > 0 ? ` [${context.join('; ')}]` : '';
    return `${diagnostic.file}${keyPath}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`;
  }).join('\n') + (diagnostics.length > 0 ? '\n' : '');
}

function formatTextSummary(queryCount: number, diagnostics: CliDiagnostic[]): string {
  if (queryCount === 0) return 'No PPL queries found in the input.\n';
  const queryLabel = queryCount === 1 ? 'PPL query' : 'PPL queries';
  if (diagnostics.length === 0) return `Checked ${queryCount} ${queryLabel}: no diagnostics.\n`;

  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  const warnings = diagnostics.filter((diagnostic) => diagnostic.severity === 'warning').length;
  const information = diagnostics.filter((diagnostic) => diagnostic.severity === 'info').length;
  const count = (value: number, singular: string, plural: string): string =>
    `${value} ${value === 1 ? singular : plural}`;
  return `Checked ${queryCount} ${queryLabel}: ${count(errors, 'error', 'errors')}, ` +
    `${count(warnings, 'warning', 'warnings')}, ` +
    `${count(information, 'informational diagnostic', 'informational diagnostics')}.\n`;
}

export async function runCli(args: readonly string[], runtime: CliRuntime = {}): Promise<number> {
  const stdout = runtime.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = runtime.stderr ?? ((text: string) => process.stderr.write(text));
  if (args.includes('--help') || args.includes('-h')) {
    stdout(HELP_TEXT);
    return 0;
  }

  let options: CliOptions;
  let projectConfig = createDefaultPplConfig();
  let configDirectory = process.cwd();
  try {
    const requestedConfig = findConfigPath(args);
    const configPath = requestedConfig !== undefined
      ? path.resolve(requestedConfig)
      : path.resolve(DEFAULT_PPL_CONFIG_FILE);
    configDirectory = path.dirname(configPath);
    try {
      const text = await readFile(configPath, 'utf8');
      projectConfig = mergePplConfigFile(parsePplConfigFile(text, configPath));
    } catch (error) {
      const missingDefaultConfig = !requestedConfig && isNodeError(error) && error.code === 'ENOENT';
      if (!missingDefaultConfig) throw error;
    }
    options = parseArgs(args, projectConfig, configDirectory);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`ppl-lint: ${message}\nUse --help for usage.\n`);
    return 2;
  }

  const hasExplicitInput =
    options.paths.length > 0 ||
    options.corpusPaths.length > 0 ||
    options.queries.length > 0 ||
    options.changedOnly;
  const fetchOnly = options.saveOpenSearchCache !== undefined && !hasExplicitInput;
  const stdinImplicit = !fetchOnly && !hasExplicitInput && runtime.stdinIsTty === false;
  if (!hasExplicitInput && !stdinImplicit && !fetchOnly) {
    stderr('ppl-lint: provide a file, directory, --query, or stdin input.\nUse --help for usage.\n');
    return 2;
  }

  try {
    const remote = resolveRemoteOptions(options, runtime.env ?? process.env);
    if (fetchOnly) {
      if (!remote || !options.saveOpenSearchCache) {
        throw new Error('Fetch-only mode requires an OpenSearch URL and --save-opensearch-cache.');
      }
      await fetchRemoteTemplates(remote, runtime.fetcher ?? DEFAULT_FETCHER, stderr, options.saveOpenSearchCache);
      if (options.outputFormat === 'json') stdout('[]\n');
      else stdout(`Saved OpenSearch cache to ${path.resolve(options.saveOpenSearchCache)}.\n`);
      return 0;
    }

    const config = projectConfig.pplLinter;
    const sources = await readInputSources(
      options,
      runtime,
      stdinImplicit,
      config.standalone.fileExtensions,
      configDirectory
    );
    if (sources.length === 0) {
      const emptyReport =
        options.outputFormat === 'json'
          ? '[]\n'
          : options.outputFormat === 'sarif' || options.outputFormat === 'junit' || options.outputFormat === 'github'
            ? formatDiagnostics([], options.outputFormat, 0)
            : 'No supported input files were found.\n';
      if (options.outputFile) {
        const resolvedOut = path.resolve(options.outputFile);
        await mkdir(path.dirname(resolvedOut), { recursive: true });
        await writeFile(resolvedOut, emptyReport, 'utf8');
      }
      stdout(emptyReport);
      return 0;
    }

    const localTemplates = await loadLocalTemplates(options.templatePaths);
    const remoteTemplates = remote
      ? await fetchRemoteTemplates(remote, runtime.fetcher ?? DEFAULT_FETCHER, stderr, options.saveOpenSearchCache)
      : [];
    const templates = [...localTemplates, ...remoteTemplates];
    const schemaEnabled = options.templatePaths.length > 0 || remote !== undefined || templates.length > 0;
    const linter = new PplLinter({
      openSearchVersion: options.openSearchVersion,
      includedIndexes: options.includedIndexes,
      rules: config.rules,
      customCommands: options.customCommands,
      customFunctions: options.customFunctions,
    });
    let result = lintSources(sources, linter, templates, schemaEnabled, config);

    if ((options.fix || options.fixDryRun) && result.proposedEdits.length > 0) {
      const fixedCount = await applyProposedEdits(sources, result.proposedEdits, options.fixDryRun);
      if (options.fix && !options.fixDryRun && fixedCount > 0) {
        result = lintSources(sources, linter, templates, schemaEnabled, config);
      }
    }

    if (options.updateBaseline) {
      const targetBaseline = options.baselinePath ?? path.resolve('.ppl-lint-baseline.json');
      await writeBaselineFile(targetBaseline, result.diagnostics);
      if (options.outputFormat === 'json') stdout('[]\n');
      else stdout(`Updated baseline at ${path.resolve(targetBaseline)} (${result.diagnostics.length} diagnostic(s)).\n`);
      return 0;
    }

    let visibleDiagnostics = result.diagnostics;
    if (options.baselinePath) {
      visibleDiagnostics = await filterWithBaseline(options.baselinePath, visibleDiagnostics);
    }
    if (options.quiet) {
      visibleDiagnostics = visibleDiagnostics.filter((d) => d.severity === 'error');
    }

    const formatted = formatDiagnostics(visibleDiagnostics, options.outputFormat, result.queryCount);
    if (options.outputFile) {
      const resolvedOut = path.resolve(options.outputFile);
      await mkdir(path.dirname(resolvedOut), { recursive: true });
      await writeFile(resolvedOut, formatted, 'utf8');
    }
    stdout(formatted);
    if (options.outputFormat === 'text') {
      stdout(formatTextSummary(result.queryCount, visibleDiagnostics));
    }

    const errorCount = visibleDiagnostics.filter((d) => d.severity === 'error').length;
    const warningCount = visibleDiagnostics.filter((d) => d.severity === 'warning').length;
    const infoCount = visibleDiagnostics.filter((d) => d.severity === 'info').length;
    const shouldFail =
      errorCount > 0 ||
      (options.failOn === 'warning' && warningCount > 0) ||
      (options.failOn === 'info' && (warningCount > 0 || infoCount > 0)) ||
      (options.maxWarnings !== undefined && warningCount > options.maxWarnings);
    return shouldFail ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`ppl-lint: ${message}\n`);
    return 2;
  }
}
