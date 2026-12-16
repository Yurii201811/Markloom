// Runs table-commands.check.ts without a browser. From the repository root:
//   node src/features/editor/codemirror/table-commands.check.mjs
import { createServer } from 'vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const server = await createServer({
  root,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
});

const checks = await server.ssrLoadModule('/src/features/editor/codemirror/table-commands.check.ts');

test('several carets leave the Markdown table unchanged', () => {
  checks.severalCaretsLeaveTheMarkdownTableUnchanged();
});

test('one caret still inserts a Markdown row', () => {
  checks.oneCaretStillInsertsAMarkdownRow();
});

test('an empty body row does not throw on insert below', () => {
  checks.emptyBodyRowDoesNotThrowOnInsertBelow();
});

test('an empty body row does not throw on insert above', () => {
  checks.emptyBodyRowDoesNotThrowOnInsertAbove();
});

test('one rich-text caret still inserts a row', () => {
  checks.oneRichTextCaretStillInsertsARow();
});

test.after(async () => {
  await server.close();
});
