// GFM tables in the source editor (#308): Tab and Shift+Tab move between cells, and every move
// tidies the table into padded columns; the table actions (#309) add, delete and align rows and
// columns. Cells come from the parse tree, never from splitting a line on `|`: an escaped `\|` is
// cell text, as the preview renders it.
import { EditorSelection, Prec, type EditorState } from '@codemirror/state';
import { keymap, type EditorView } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { TableAction } from '../types';

export type Align = 'left' | 'center' | 'right' | null;

export interface TableModel {
  /** Start of the table's first line and end of its last */
  from: number;
  to: number;
  /** The header row, then the body rows; the delimiter line is `align` */
  rows: string[][];
  align: Align[];
  /** The cell that holds the caret, as indexes into `rows` (the delimiter line counts as the header) */
  row: number;
  col: number;
}

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>['resolve']>;

interface SplitRow {
  cells: string[];
  /** Whether an empty edge cell before the first pipe was dropped */
  lead: boolean;
}

interface Layout {
  text: string;
  /** Where each cell's text starts in `text`, by row and column */
  starts: number[][];
}

/** The narrowest delimiter cell GFM tools write (`---`, `:-:`) */
const MIN_WIDTH = 3;

/** Emoji, and the East Asian wide and fullwidth ranges, take two columns in a monospace font */
const WIDE = /\p{Extended_Pictographic}|[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u;

/** Containers whose line prefixes (`> `, list indents) this slice doesn't rewrite */
const CONTAINERS = new Set(['Blockquote', 'ListItem']);

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The columns `text` takes in a monospace font: two per wide grapheme, one per other grapheme */
export function displayWidth(text: string): number {
  let width = 0;

  for (const { segment } of graphemes.segment(text)) width += WIDE.test(segment) ? 2 : 1;

  return width;
}

/**
 * Splits a row at its pipes (offsets into `text`). A pipe at either edge only closes the row, as in
 * the GFM parser.
 */
function splitRow(text: string, pipes: number[]): SplitRow {
  const bounds = [-1, ...pipes, text.length];
  const cells: string[] = [];

  for (let i = 0; i + 1 < bounds.length; i++) cells.push(text.slice(bounds[i] + 1, bounds[i + 1]).trim());

  const lead = pipes.length > 0 && cells[0] === '';

  if (lead) cells.shift();

  if (pipes.length > 0 && cells[cells.length - 1] === '') cells.pop();

  return { cells, lead };
}

/** The column of the cell that holds `offset` in a row split by `pipes` */
function columnAt(offset: number, pipes: number[], lead: boolean, cellCount: number): number {
  let before = 0;

  for (const pipe of pipes) if (pipe < offset) before++;

  return Math.max(0, Math.min(cellCount - 1, before - (lead ? 1 : 0)));
}

function alignOf(cell: string): Align {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');

  if (left && right) return 'center';

  if (left) return 'left';

  return right ? 'right' : null;
}

/** The table node that holds `pos` in `tree`, unless it sits in a quote or a list item */
function tableNodeIn(tree: ReturnType<typeof syntaxTree>, pos: number): SyntaxNode | null {
  for (const side of [-1, 1] as const) {
    let table: SyntaxNode | null = null;

    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (node.name === 'Table') table = node;
      else if (table && CONTAINERS.has(node.name)) return null;
    }

    if (table) return table;
  }

  return null;
}

function tableNodeAt(state: EditorState, pos: number): SyntaxNode | null {
  return tableNodeIn(ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state), pos);
}

/**
 * Whether the table actions apply at `pos`. Reads the tree parsed so far, never parsing more:
 * it runs on every caret move, for the toolbar.
 */
export function isInTable(state: EditorState, pos: number): boolean {
  return tableNodeIn(syntaxTree(state), pos) !== null;
}

/** The GFM table around `pos` with its cells and the caret's cell, or null outside a table */
export function tableAt(state: EditorState, pos: number): TableModel | null {
  const table = tableNodeAt(state, pos);

  if (!table) return null;

  const { doc } = state;
  const rows: string[][] = [];
  let align: Align[] = [];
  let row = 0;
  let col = 0;

  for (let child = table.firstChild; child; child = child.nextSibling) {
    const text = doc.sliceString(child.from, child.to);
    const isDelimiterLine = child.name === 'TableDelimiter';
    const pipes: number[] = [];

    if (isDelimiterLine) {
      for (let i = text.indexOf('|'); i >= 0; i = text.indexOf('|', i + 1)) pipes.push(i);
    } else {
      for (let cell = child.firstChild; cell; cell = cell.nextSibling) {
        if (cell.name === 'TableDelimiter') pipes.push(cell.from - child.from);
      }
    }

    const { cells, lead } = splitRow(text, pipes);
    const holdsCaret = doc.lineAt(child.from).number === doc.lineAt(pos).number;

    if (isDelimiterLine) align = cells.map(alignOf);
    else rows.push(cells);

    if (holdsCaret) {
      row = Math.max(0, rows.length - 1);
      col = columnAt(pos - child.from, pipes, lead, cells.length);
    }
  }

  return { from: doc.lineAt(table.from).from, to: doc.lineAt(table.to).to, rows, align, row, col };
}

function delimiterCell(align: Align, width: number): string {
  if (align === 'center') return `:${'-'.repeat(width - 2)}:`;

  if (align === 'left') return `:${'-'.repeat(width - 1)}`;

  if (align === 'right') return `${'-'.repeat(width - 1)}:`;

  return '-'.repeat(width);
}

/**
 * Lays the table out in padded columns. The header and delimiter keep the header's column count
 * (GFM needs them equal); a short row gets empty cells and a long one keeps its extra cells.
 */
function layout(rows: string[][], align: Align[]): Layout {
  const columns = rows[0]?.length ?? 0;
  const padded = rows.map((cells) => (cells.length < columns ? [...cells, ...Array<string>(columns - cells.length).fill('')] : cells));
  const widths: number[] = [];

  for (const cells of padded) {
    cells.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? MIN_WIDTH, displayWidth(cell));
    });
  }

  const lines: string[] = [];
  const starts: number[][] = [];
  let offset = 0;

  // Takes cells already padded to their column's width; returns where each one starts
  const addLine = (cells: string[]): number[] => {
    const cellStarts: number[] = [];
    let line = '|';

    for (const cell of cells) {
      cellStarts.push(offset + line.length + 1);
      line += ` ${cell} |`;
    }

    lines.push(line);
    offset += line.length + 1;

    return cellStarts;
  };

  padded.forEach((cells, index) => {
    starts.push(addLine(cells.map((cell, column) => cell + ' '.repeat(widths[column] - displayWidth(cell)))));

    if (index === 0) addLine(widths.slice(0, columns).map((width, column) => delimiterCell(align[column] ?? null, width)));
  });

  return { text: lines.join('\n'), starts };
}

/** The table as padded, aligned Markdown */
export function formatTable(model: TableModel): string {
  return layout(model.rows, model.align).text;
}

/** Formats the table around the caret and moves to the next (`1`) or previous (`-1`) cell */
function moveCell(view: EditorView, step: 1 | -1): boolean {
  const { state } = view;

  if (state.selection.ranges.length > 1) return false;

  const model = tableAt(state, state.selection.main.head);

  if (!model || model.rows.length === 0) return false;

  const columns = model.rows[0].length;
  const rows = [...model.rows];
  const rowLength = (index: number) => Math.max(columns, rows[index].length);
  let { row, col } = model;

  if (step === 1) {
    if (col + 1 < rowLength(row)) col++;
    else if (row + 1 < rows.length) [row, col] = [row + 1, 0];
    else {
      // Tab in the last cell starts a new row
      rows.push(Array<string>(columns).fill(''));
      [row, col] = [rows.length - 1, 0];
    }
  } else if (col > 0) col--;
  else if (row > 0) [row, col] = [row - 1, rowLength(row - 1) - 1];

  writeTable(view, model, { ...model, rows, row, col });

  return true;
}

/** Replaces the `before` table with `after`, formatted, and puts the caret in `after`'s cell */
function writeTable(view: EditorView, before: TableModel, after: TableModel): void {
  const { text, starts } = layout(after.rows, after.align);
  const anchor = before.from + starts[after.row][after.col];

  if (text === view.state.sliceDoc(before.from, before.to)) {
    view.dispatch({ selection: EditorSelection.cursor(anchor), scrollIntoView: true });

    return;
  }

  // One transaction, so one Ctrl+Z restores the table and the caret
  view.dispatch({
    changes: { from: before.from, to: before.to, insert: text },
    selection: EditorSelection.cursor(anchor),
    scrollIntoView: true,
    userEvent: 'input.format',
  });
}

/** The rows with every short row filled out to the header's width; a long row keeps its extra cells */
function paddedRows(model: TableModel): string[][] {
  const columns = model.rows[0].length;

  return model.rows.map((cells) => (cells.length < columns ? [...cells, ...Array<string>(columns - cells.length).fill('')] : [...cells]));
}

/** The caret's column, kept inside the header's columns (a long row's extra cells aren't a column) */
function caretColumn(model: TableModel): number {
  return Math.min(model.col, model.rows[0].length - 1);
}

/** Adds an empty body row at `at` (1 is just below the header) and puts the caret in it */
export function insertRow(model: TableModel, at: number): TableModel | null {
  if (at < 1 || at > model.rows.length) return null;

  const rows = paddedRows(model);

  rows.splice(at, 0, Array<string>(model.rows[0].length).fill(''));

  return { ...model, rows, row: at, col: caretColumn(model) };
}

/** Removes body row `index`; the header and a table's only body row stay */
export function deleteRow(model: TableModel, index: number): TableModel | null {
  if (index < 1 || index >= model.rows.length || model.rows.length <= 2) return null;

  const rows = paddedRows(model);

  rows.splice(index, 1);

  return { ...model, rows, row: Math.min(index, rows.length - 1), col: caretColumn(model) };
}

/** Adds an empty, unaligned column at `at` and puts the caret in it */
export function insertColumn(model: TableModel, at: number): TableModel | null {
  const columns = model.rows[0].length;

  if (at < 0 || at > columns) return null;

  const rows = paddedRows(model);
  const align = Array.from({ length: columns }, (_, index) => model.align[index] ?? null);

  for (const cells of rows) cells.splice(at, 0, '');

  align.splice(at, 0, null);

  return { ...model, rows, align, col: at };
}

/** Removes column `index`; a table's only column stays */
export function deleteColumn(model: TableModel, index: number): TableModel | null {
  const columns = model.rows[0].length;

  if (index < 0 || index >= columns || columns <= 1) return null;

  const rows = paddedRows(model);
  const align = model.align.filter((_, column) => column !== index);

  for (const cells of rows) cells.splice(index, 1);

  return { ...model, rows, align, col: Math.min(index, columns - 2) };
}

/** Sets column `index`'s alignment */
export function setAlign(model: TableModel, index: number, value: Align): TableModel | null {
  const columns = model.rows[0].length;

  if (index < 0 || index >= columns) return null;

  const align = Array.from({ length: columns }, (_, column) => (column === index ? value : (model.align[column] ?? null)));

  return { ...model, align, col: index };
}

/** The table after `action`, with the caret's new cell; null when the action doesn't apply here */
function editTable(model: TableModel, action: TableAction): TableModel | null {
  const { row } = model;
  const col = caretColumn(model);

  switch (action) {
    case 'tableRowAbove':
      return insertRow(model, row);
    case 'tableRowBelow':
      return insertRow(model, row + 1);
    case 'tableDeleteRow':
      return deleteRow(model, row);
    case 'tableColLeft':
      return insertColumn(model, col);
    case 'tableColRight':
      return insertColumn(model, col + 1);
    case 'tableDeleteCol':
      return deleteColumn(model, col);
    case 'tableAlignLeft':
      return setAlign(model, col, 'left');
    case 'tableAlignCenter':
      return setAlign(model, col, 'center');
    case 'tableAlignRight':
      return setAlign(model, col, 'right');
    case 'tableFormat':
      return { ...model, col };
  }
}

/**
 * Applies a table action to the table around the caret and formats it, as one transaction (one
 * Ctrl+Z). Outside a table, with several carets, or where the action doesn't apply (the header
 * row, the only body row or column), nothing changes.
 */
export function runTableAction(view: EditorView, action: TableAction): void {
  const { state } = view;

  // Several carets: same as Tab. Writing the table would keep only the main caret.
  if (state.selection.ranges.length > 1) return;

  const model = tableAt(state, state.selection.main.head);

  if (!model || model.rows.length === 0) return;

  const edited = editTable(model, action);

  if (edited) writeTable(view, model, edited);
}

export const nextTableCell = (view: EditorView): boolean => moveCell(view, 1);

export const prevTableCell = (view: EditorView): boolean => moveCell(view, -1);

/** Above Tab's indentation; listed after `linkUrlStep`, so a new link's Tab step still wins */
export const tableKeymap = Prec.high(
  keymap.of([
    { key: 'Tab', run: nextTableCell },
    { key: 'Shift-Tab', run: prevTableCell },
  ])
);
