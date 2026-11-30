import * as vscode from 'vscode';
import { findResourceFiles, poeOptions, type ResourceKind } from './resources';
import { poeEntries, resolveToolium, tooliumLanguage, tooliumOptionValue, yamlTranslations } from './resolver';
import { jsonChild, jsonTree } from './tree';

export async function resourcePreview(
  source: vscode.Uri, kind: ResourceKind, reference: string, path: string[], token: vscode.CancellationToken
): Promise<string[]> {
  if (kind === 'LANG') return languagePreview(source, path, reference.includes('::'), token);
  const candidates = await findResourceFiles(source, kind, token);
  const options = kind === 'POE' ? poeOptions(vscode.workspace.getConfiguration('tooliumResources', source)) : undefined;
  const values: string[] = [];
  let bestPriority = Infinity;
  for (const uri of candidates) {
    if (token.isCancellationRequested) return [];
    try {
      const resource = await vscode.workspace.openTextDocument(uri);
      if (token.isCancellationRequested) return [];
      const text = resource.getText();
      if (kind === 'POE') {
        for (const { entry, match } of poeEntries(text, reference, options)) {
          const priority = match.priority ?? 0;
          if (priority > bestPriority) break;
          if (priority < bestPriority) {
            bestPriority = priority;
            values.length = 0;
          }
          const definition = jsonChild(entry, 'definition')?.value;
          if (definition?.type === 'string') {
            addPreview(values, uri, definition.value || '""');
            if (values.length > 8) break;
          }
        }
      } else if (kind === 'TOOLIUM') {
        for (const match of resolveToolium(text, reference)) {
          addPreview(values, uri, tooliumOptionValue(text, match.offset) || '""');
        }
      } else {
        let node = jsonTree(text);
        for (const segment of path) node = jsonChild(node, segment)?.value;
        if (node && node.type !== 'object' && node.type !== 'array') {
          addPreview(values, uri, text.slice(node.offset, node.offset + node.length));
        }
      }
      if (kind !== 'POE' && values.length > 8) break;
    } catch {
      // Continue looking in the remaining configuration files.
    }
  }
  return values;
}

function addPreview(values: string[], uri: vscode.Uri, value: string): void {
  if (values.length === 8) values.push('…');
  else if (values.length < 8) {
    const excerpt = value.length > 300 ? value.slice(0, 300) + '…' : value;
    values.push(`${vscode.workspace.asRelativePath(uri)} · ${excerpt}`);
  }
}

async function configuredLanguage(source: vscode.Uri, token: vscode.CancellationToken): Promise<string | undefined> {
  const candidates = await findResourceFiles(source, 'TOOLIUM', token);
  const languages = new Map<string, string | null>();
  // Discovery sorts local-toolium.cfg before toolium.cfg in each directory.
  for (const uri of candidates) {
    if (token.isCancellationRequested) return;
    const directory = vscode.Uri.joinPath(uri, '..').toString();
    if (languages.has(directory)) continue;
    try {
      const language = tooliumLanguage((await vscode.workspace.openTextDocument(uri)).getText());
      if (language !== undefined) languages.set(directory, language);
    } catch {
      // Configuration files are optional.
    }
  }
  const distinct = new Set(languages.values());
  if (distinct.size === 1) return distinct.values().next().value ?? undefined;
}

async function languagePreview(
  source: vscode.Uri, path: string[], explicit: boolean, token: vscode.CancellationToken
): Promise<string[]> {
  const key = explicit ? path.slice(0, -1) : path;
  const language = explicit ? path[path.length - 1] : await configuredLanguage(source, token);
  if (token.isCancellationRequested) return [];
  const candidates = await findResourceFiles(source, 'LANG', token);
  const translations = new Set<string>();
  for (const uri of candidates) {
    if (token.isCancellationRequested) return [];
    try {
      const resource = await vscode.workspace.openTextDocument(uri);
      for (const value of yamlTranslations(resource.getText(), key, language)) {
        translations.add(value);
        if (translations.size > 8) return [...translations].slice(0, 8).concat('…');
      }
    } catch {
      // Continue looking in the remaining resource files.
    }
  }
  return [...translations];
}
