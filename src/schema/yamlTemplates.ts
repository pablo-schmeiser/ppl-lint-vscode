import * as YAML from 'yaml';
import {
  IndexTemplate,
  parseIndexTemplateDocuments,
  registerYamlDocumentParser,
} from '../core/indexTemplates';

export function parseYamlDocuments(text: string): unknown[] {
  const docs: unknown[] = [];
  for (const document of YAML.parseAllDocuments(text)) {
    if (document.errors.length > 0) continue;
    docs.push(document.toJS());
  }
  return docs;
}

registerYamlDocumentParser(parseYamlDocuments);

export function parseIndexTemplates(text: string, source: string): IndexTemplate[] {
  return parseIndexTemplateDocuments(parseYamlDocuments(text), source);
}
