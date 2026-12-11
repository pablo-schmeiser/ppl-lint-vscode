import * as vscode from 'vscode';

export class PplCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  public provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== 'PPL') {
        continue;
      }

      const rawCode =
        typeof diagnostic.code === 'object' && diagnostic.code !== null
          ? diagnostic.code.value
          : diagnostic.code;
      const code = rawCode !== undefined ? String(rawCode) : undefined;
      const data = (diagnostic as any).data;

      // PPL003: Unknown command
      if (code === 'PPL003') {
        const suggestion = data?.suggestion;
        if (suggestion) {
          const action = new vscode.CodeAction(
            `Change to '${suggestion}'`,
            vscode.CodeActionKind.QuickFix
          );
          action.diagnostics = [diagnostic];
          action.isPreferred = true;
          action.edit = new vscode.WorkspaceEdit();
          action.edit.replace(document.uri, diagnostic.range, suggestion);
          actions.push(action);
        }
      }

      // PPL005: Unknown function
      if (code === 'PPL005' && data?.suggestion) {
        const action = new vscode.CodeAction(
          `Change to function '${data.suggestion}'`,
          vscode.CodeActionKind.QuickFix
        );
        action.diagnostics = [diagnostic];
        action.isPreferred = true;
        action.edit = new vscode.WorkspaceEdit();
        action.edit.replace(document.uri, diagnostic.range, data.suggestion);
        actions.push(action);
      }

      // PPL012: Undeclared field
      if (code === 'PPL012' && data?.suggestion) {
        const action = new vscode.CodeAction(
          `Change to field '${data.suggestion}'`,
          vscode.CodeActionKind.QuickFix
        );
        action.diagnostics = [diagnostic];
        action.isPreferred = true;
        action.edit = new vscode.WorkspaceEdit();
        action.edit.replace(document.uri, diagnostic.range, data.suggestion);
        actions.push(action);
      }
    }

    return actions;
  }
}
