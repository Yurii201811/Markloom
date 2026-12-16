// GFM table actions in rich text (#309), the twin of codemirror/table.ts: each one rebuilds the
// table around the caret and replaces it in one transaction, so one Ctrl+Z restores it. Outside a
// table, on the header row, or on a table's only body row or column, nothing changes. Insert row
// does nothing when the first body row has no cell to copy.
import { Fragment, type Node, type NodeType } from '@milkdown/kit/prose/model';
import { Selection, type EditorState, type Transaction } from '@milkdown/kit/prose/state';
import { findTable } from '@milkdown/kit/prose/tables';
import type { TableAction } from '../types';

type Alignment = 'left' | 'center' | 'right' | null;

interface Row {
  /** The row node the cells go back into (a body row for a new row) */
  node: Node;
  cells: Node[];
}

/** The table's rows and the cell that gets the caret afterwards */
interface TableEdit {
  rows: Row[];
  row: number;
  col: number;
  /** The caret's offset in that cell's content; 0 (its start) for a new or neighbouring cell */
  offset: number;
}

interface CaretTable {
  node: Node;
  pos: number;
  rows: Row[];
  row: number;
  col: number;
  offset: number;
}

const ALIGNMENTS: Partial<Record<TableAction, Alignment>> = {
  tableAlignLeft: 'left',
  tableAlignCenter: 'center',
  tableAlignRight: 'right',
};

function rowsOf(table: Node): Row[] {
  const rows: Row[] = [];

  table.forEach((node) => {
    const cells: Node[] = [];

    node.forEach((cell) => {
      cells.push(cell);
    });
    rows.push({ node, cells });
  });

  return rows;
}

/** The table that holds the caret's cell, or null when the caret isn't in a table cell */
function caretTable(state: EditorState): CaretTable | null {
  const { $head } = state.selection;
  const found = findTable($head);

  // The table's rows sit one level below it and their cells two
  if (!found || $head.depth < found.depth + 2) return null;

  return {
    node: found.node,
    pos: found.pos,
    rows: rowsOf(found.node),
    row: $head.index(found.depth),
    col: $head.index(found.depth + 1),
    offset: $head.pos - $head.start(found.depth + 2),
  };
}

/** An empty cell of `type` holding one paragraph, as the GFM schema's cells do */
function emptyCell(state: EditorState, type: NodeType, alignment: Alignment): Node {
  return type.create({ alignment }, state.schema.nodes.paragraph.create());
}

function insertRow(state: EditorState, table: CaretTable, at: number): TableEdit | null {
  // A body row can't go above the header
  if (at < 1 || at > table.rows.length) return null;

  // The new row copies the first body row's cell type, so that row needs a cell, as insertColumn requires
  const template = table.rows[1];

  if (!template || template.cells.length === 0) return null;

  const cellType = template.cells[0].type;
  const cells = table.rows[0].cells.map((header) => emptyCell(state, cellType, header.attrs.alignment));
  const rows = [...table.rows];

  rows.splice(at, 0, { node: template.node, cells });

  return { rows, row: at, col: table.col, offset: 0 };
}

function deleteRow(table: CaretTable): TableEdit | null {
  const { row } = table;

  if (row < 1 || table.rows.length <= 2) return null;

  const rows = table.rows.filter((_, index) => index !== row);

  return { rows, row: Math.min(row, rows.length - 1), col: table.col, offset: 0 };
}

function insertColumn(state: EditorState, table: CaretTable, at: number): TableEdit | null {
  // A new cell takes its row's cell type (header or body), so every row needs one to copy
  if (table.rows.some(({ cells }) => cells.length === 0)) return null;

  const rows = table.rows.map(({ node, cells }) => {
    const next = [...cells];

    next.splice(at, 0, emptyCell(state, cells[0].type, null));

    return { node, cells: next };
  });

  return { rows, row: table.row, col: at, offset: 0 };
}

function deleteColumn(table: CaretTable): TableEdit | null {
  const { col } = table;
  const columns = table.rows[0].cells.length;

  if (columns <= 1) return null;

  const rows = table.rows.map(({ node, cells }) => ({ node, cells: cells.filter((_, index) => index !== col) }));

  return { rows, row: table.row, col: Math.min(col, columns - 2), offset: 0 };
}

function setAlign(table: CaretTable, alignment: Alignment): TableEdit {
  const { col } = table;

  const rows = table.rows.map(({ node, cells }) => ({
    node,
    cells: cells.map((cell, index) => (index === col ? cell.type.create({ ...cell.attrs, alignment }, cell.content, cell.marks) : cell)),
  }));

  return { rows, row: table.row, col, offset: table.offset };
}

function editTable(state: EditorState, table: CaretTable, action: TableAction): TableEdit | null {
  const alignment = ALIGNMENTS[action];

  if (alignment !== undefined) return setAlign(table, alignment);

  switch (action) {
    case 'tableRowAbove':
      return insertRow(state, table, table.row);
    case 'tableRowBelow':
      return insertRow(state, table, table.row + 1);
    case 'tableDeleteRow':
      return deleteRow(table);
    case 'tableColLeft':
      return insertColumn(state, table, table.col);
    case 'tableColRight':
      return insertColumn(state, table, table.col + 1);
    case 'tableDeleteCol':
      return deleteColumn(table);
    // Rich text always writes a formatted table
    default:
      return null;
  }
}

/** Where the content of cell (`row`, `col`) starts in a table placed at `pos` */
function cellContentStart(table: Node, pos: number, row: number, col: number): number {
  let at = pos + 1;

  for (let index = 0; index < row; index++) at += table.child(index).nodeSize;

  const rowNode = table.child(row);

  at += 1;

  for (let index = 0; index < col; index++) at += rowNode.child(index).nodeSize;

  return at + 1;
}

/** The transaction for `action` on the table at the caret, or null when there's nothing to do */
export function tableActionTransaction(state: EditorState, action: TableAction): Transaction | null {
  const table = caretTable(state);

  if (!table) return null;

  const edit = editTable(state, table, action);

  if (!edit) return null;

  const rebuilt = table.node.copy(Fragment.from(edit.rows.map(({ node, cells }) => node.copy(Fragment.from(cells)))));
  const tr = state.tr.replaceWith(table.pos, table.pos + table.node.nodeSize, rebuilt);
  const caret = cellContentStart(rebuilt, table.pos, edit.row, edit.col) + edit.offset;

  return tr.setSelection(Selection.near(tr.doc.resolve(caret))).scrollIntoView();
}

/** A copy of `table` with every cell unaligned, so it writes `---` delimiters like Markdown mode's table */
export function withoutAlignment(table: Node): Node {
  return table.copy(
    Fragment.from(
      rowsOf(table).map(({ node, cells }) =>
        node.copy(Fragment.from(cells.map((cell) => cell.type.create({ ...cell.attrs, alignment: null }, cell.content, cell.marks))))
      )
    )
  );
}
