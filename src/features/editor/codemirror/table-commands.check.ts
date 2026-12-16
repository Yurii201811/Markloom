// Regression checks for table commands (#325). Run from the repository root:
//   node src/features/editor/codemirror/table-commands.check.mjs
// Several carets must not be collapsed into one, and a body row with no cells must not throw.
import { markdown } from '@codemirror/lang-markdown';
import { EditorSelection, EditorState as SourceState, type TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { Schema, type Node } from '@milkdown/kit/prose/model';
import { EditorState as RichState, TextSelection } from '@milkdown/kit/prose/state';
import type { TableAction } from '../types';
import { runTableAction } from './table';
import { tableActionTransaction } from '../milkdown/table';

const SOURCE = '| a | b |\n| --- | --- |\n| c | d |\n';

interface HeadlessSource {
  state: SourceState;
  dispatch(spec: TransactionSpec): void;
}

/** A source editor with one caret per offset. `main` is which caret the action would use. */
function headlessSource(doc: string, carets: readonly number[], main: number): HeadlessSource {
  let state = SourceState.create({
    doc,
    selection: EditorSelection.create(
      carets.map((pos) => EditorSelection.cursor(pos)),
      main
    ),
    // The source editor turns this on (SplitViewEditor basicSetup). Without it CodeMirror keeps one caret.
    extensions: [SourceState.allowMultipleSelections.of(true), markdown({ extensions: GFM })],
  });

  return {
    get state() {
      return state;
    },
    dispatch(spec) {
      // EditorState.update returns the transaction; the editor keeps its new state.
      state = state.update(spec).state;
    },
  };
}

function pipeRows(doc: string): number {
  return doc.split('\n').filter((line) => line.startsWith('|')).length;
}

function runSource(view: HeadlessSource, action: TableAction): void {
  // SAFETY: runTableAction only reads `state` and calls `dispatch`. The real view's DOM is unused.
  runTableAction(view as EditorView, action);
}

/** Rich-text schema with the same table roles and an optional empty body row (`(table_cell)*`). */
const richSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'text*', group: 'block' },
    text: { group: 'inline' },
    table: { content: 'table_header_row table_row+', group: 'block', tableRole: 'table' },
    table_header_row: { content: 'table_header*', tableRole: 'row' },
    table_row: { content: 'table_cell*', tableRole: 'row' },
    table_header: { content: 'paragraph', tableRole: 'header_cell', attrs: { alignment: { default: 'left' } } },
    table_cell: { content: 'paragraph', tableRole: 'cell', attrs: { alignment: { default: 'left' } } },
  },
});

function paragraph(text: string): Node {
  return richSchema.nodes.paragraph.create(null, text === '' ? null : richSchema.text(text));
}

function headerRow(texts: readonly string[]): Node {
  return richSchema.nodes.table_header_row.create(
    null,
    texts.map((text) => richSchema.nodes.table_header.create({ alignment: 'left' }, paragraph(text)))
  );
}

function bodyRow(texts: readonly string[]): Node {
  return richSchema.nodes.table_row.create(
    null,
    texts.map((text) => richSchema.nodes.table_cell.create({ alignment: 'left' }, paragraph(text)))
  );
}

function richDoc(rows: readonly Node[]): Node {
  return richSchema.nodes.doc.create(null, richSchema.nodes.table.create(null, rows));
}

function caretAt(doc: Node, text: string): RichState {
  let at = -1;

  doc.descendants((node, pos) => {
    if (at >= 0) return false;

    if (node.isText && node.text === text) at = pos;

    return true;
  });

  if (at < 0) throw new Error(`missing text ${text}`);

  return RichState.create({ doc, selection: TextSelection.create(doc, at) });
}

function tableChildCount(doc: Node): number {
  let count = -1;

  doc.descendants((node) => {
    if (node.type.spec.tableRole === 'table') count = node.childCount;
  });

  return count;
}

export function severalCaretsLeaveTheMarkdownTableUnchanged(): void {
  const view = headlessSource(SOURCE, [SOURCE.indexOf('a'), SOURCE.indexOf('c')], 1);
  const heads = view.state.selection.ranges.map((range) => range.head);

  runSource(view, 'tableRowBelow');

  const doc = view.state.doc.toString();

  if (doc !== SOURCE || view.state.selection.ranges.length !== heads.length) {
    throw new Error(
      `several carets changed the table or the carets (${view.state.selection.ranges.length} left):\n${doc}`
    );
  }

  view.state.selection.ranges.forEach((range, index) => {
    if (range.head !== heads[index]) throw new Error(`caret ${index} moved from ${heads[index]} to ${range.head}`);
  });
}

export function oneCaretStillInsertsAMarkdownRow(): void {
  const view = headlessSource(SOURCE, [SOURCE.indexOf('c')], 0);

  runSource(view, 'tableRowBelow');

  const doc = view.state.doc.toString();

  if (pipeRows(doc) !== pipeRows(SOURCE) + 1) throw new Error(`expected one new row:\n${doc}`);

  if (!doc.includes('c') || !doc.includes('d')) throw new Error(`the original cells were lost:\n${doc}`);
}

export function emptyBodyRowDoesNotThrowOnInsertBelow(): void {
  const state = caretAt(richDoc([headerRow(['H']), bodyRow([])]), 'H');
  const edit = tableActionTransaction(state, 'tableRowBelow');

  if (edit !== null) throw new Error('insert below an empty body row should do nothing');
}

export function emptyBodyRowDoesNotThrowOnInsertAbove(): void {
  const state = caretAt(richDoc([headerRow(['H']), bodyRow([]), bodyRow(['x'])]), 'x');
  const edit = tableActionTransaction(state, 'tableRowAbove');

  if (edit !== null) throw new Error('insert above, copying an empty body row, should do nothing');
}

export function oneRichTextCaretStillInsertsARow(): void {
  const state = caretAt(richDoc([headerRow(['H', 'I']), bodyRow(['c', 'd'])]), 'c');
  const edit = tableActionTransaction(state, 'tableRowBelow');

  if (edit === null) throw new Error('a normal rich-text table should gain a row');

  if (tableChildCount(edit.doc) !== tableChildCount(state.doc) + 1) {
    throw new Error(`expected 3 rows, found ${tableChildCount(edit.doc)}`);
  }
}
