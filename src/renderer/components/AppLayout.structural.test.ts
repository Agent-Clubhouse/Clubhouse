import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

function parseFile(filePath: string): ts.SourceFile {
  const source = readFileSync(filePath, 'utf-8');
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function collectJsxTagNames(node: ts.Node): Set<string> {
  const tags = new Set<string>();
  function visit(n: ts.Node) {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (ts.isIdentifier(n.tagName)) tags.add(n.tagName.text);
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return tags;
}

describe('Repository imports placement', () => {
  it('lives in the update notice area rather than title bars', () => {
    const chromeTitleBar = parseFile(join(__dirname, '../chrome/ChromeTitleBar.tsx'));
    const notices = parseFile(join(__dirname, '../features/app/AppNotices.tsx'));
    expect(collectJsxTagNames(notices)).toContain('RepositoryImports');
    expect(collectJsxTagNames(notices)).toContain('UpdateBanner');
    expect(collectJsxTagNames(chromeTitleBar)).not.toContain('RepositoryImports');
  });
});
