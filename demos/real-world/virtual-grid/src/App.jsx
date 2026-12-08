import { useMemo, useRef, useState } from 'react';
import {
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { makeAccounts, STATUSES } from './data.js';

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const num = new Intl.NumberFormat('en-US');
const date = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
const STATUS_LABEL = { active: 'Active', trialing: 'Trialing', past_due: 'Past due', paused: 'Paused', churned: 'Churned' };

function StatusBadge({ value }) {
  return <span className={`badge badge-${value}`}>{STATUS_LABEL[value]}</span>;
}

function SortIcon({ dir }) {
  if (dir === 'asc') return <span className="sort-icon" aria-hidden="true">▲</span>;
  if (dir === 'desc') return <span className="sort-icon" aria-hidden="true">▼</span>;
  return <span className="sort-icon idle" aria-hidden="true">↕</span>;
}

const columns = [
  {
    id: 'select',
    size: 44,
    enableSorting: false,
    header: ({ table }) => (
      <input
        type="checkbox"
        aria-label="Select all rows"
        checked={table.getIsAllRowsSelected()}
        ref={(el) => el && (el.indeterminate = table.getIsSomeRowsSelected())}
        onChange={table.getToggleAllRowsSelectedHandler()}
      />
    ),
    cell: ({ row }) => (
      <input type="checkbox" aria-label={`Select row ${row.original.id}`} checked={row.getIsSelected()} onChange={row.getToggleSelectedHandler()} />
    ),
  },
  { accessorKey: 'id', header: 'ID', size: 80, cell: (c) => <span className="mono muted">#{c.getValue()}</span> },
  {
    accessorKey: 'name',
    header: 'Name',
    size: 220,
    cell: ({ row }) => (
      <div className="person">
        <span className="avatar" aria-hidden="true">{row.original.name.split(' ').map((p) => p[0]).join('')}</span>
        <span className="person-text">
          <span className="person-name">{row.original.name}</span>
          <span className="person-email">{row.original.email}</span>
        </span>
      </div>
    ),
  },
  { accessorKey: 'company', header: 'Company', size: 150 },
  { accessorKey: 'role', header: 'Role', size: 110 },
  { accessorKey: 'country', header: 'Country', size: 140 },
  { accessorKey: 'status', header: 'Status', size: 120, filterFn: 'equals', cell: (c) => <StatusBadge value={c.getValue()} /> },
  { accessorKey: 'plan', header: 'Plan', size: 110 },
  { accessorKey: 'mrr', header: 'MRR', size: 110, meta: { align: 'right' }, cell: (c) => money.format(c.getValue()) },
  { accessorKey: 'seats', header: 'Seats', size: 90, meta: { align: 'right' }, cell: (c) => num.format(c.getValue()) },
  { accessorKey: 'signedUp', header: 'Signed up', size: 130, cell: (c) => date.format(c.getValue()) },
  { accessorKey: 'lastSeen', header: 'Last seen', size: 130, cell: (c) => date.format(c.getValue()) },
];

export default function App() {
  const data = useMemo(() => makeAccounts(10_000), []);
  const [sorting, setSorting] = useState([]);
  const [globalFilter, setGlobalFilter] = useState('');
  const [columnFilters, setColumnFilters] = useState([]);
  const [rowSelection, setRowSelection] = useState({});

  const table = useReactTable({
    data,
    columns,
    state: { sorting, globalFilter, columnFilters, rowSelection },
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    onColumnFiltersChange: setColumnFilters,
    onRowSelectionChange: setRowSelection,
    getRowId: (row) => String(row.id),
    enableRowSelection: true,
    enableMultiSort: true,
    globalFilterFn: 'includesString',
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const { rows } = table.getRowModel();
  const scrollRef = useRef(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 52,
    overscan: 10,
  });
  const items = virtualizer.getVirtualItems();
  const totalWidth = table.getTotalSize();
  const statusFilter = table.getColumn('status').getFilterValue() ?? '';
  const selected = Object.keys(rowSelection).length;
  const totalMrr = useMemo(() => rows.reduce((s, r) => s + r.original.mrr, 0), [rows]);

  return (
    <div className="shell">
      <header className="appbar">
        <div className="brand">
          <span className="logo" aria-hidden="true" />
          <span>Northstar CRM</span>
        </div>
        <nav aria-label="Main">
          <a className="active" href="#">Accounts</a>
          <a href="#">Pipelines</a>
          <a href="#">Reports</a>
        </nav>
      </header>

      <main className="content">
        <div className="titlebar">
          <div>
            <h1>Accounts</h1>
            <p className="muted">10,000 accounts, virtualized with TanStack Virtual. Click a header to sort (shift-click to sort by several columns).</p>
          </div>
          <dl className="stats">
            <div><dt>Matching</dt><dd data-testid="matching">{num.format(rows.length)}</dd></div>
            <div><dt>Rendered rows</dt><dd data-testid="rendered">{items.length}</dd></div>
            <div><dt>Selected</dt><dd data-testid="selected">{num.format(selected)}</dd></div>
            <div><dt>Total MRR</dt><dd>{money.format(totalMrr)}</dd></div>
          </dl>
        </div>

        <div className="toolbar">
          <input
            className="search"
            type="search"
            placeholder="Search name, email, company, country…"
            aria-label="Search accounts"
            value={globalFilter}
            onChange={(e) => setGlobalFilter(e.target.value)}
          />
          <select aria-label="Filter by status" value={statusFilter} onChange={(e) => table.getColumn('status').setFilterValue(e.target.value || undefined)}>
            <option value="">All statuses</option>
            {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </select>
          {sorting.length > 0 && (
            <button type="button" className="ghost" onClick={() => setSorting([])}>
              Clear sort ({sorting.map((s) => `${s.id} ${s.desc ? '↓' : '↑'}`).join(', ')})
            </button>
          )}
          {selected > 0 && (
            <button type="button" className="ghost" onClick={() => setRowSelection({})}>Clear selection</button>
          )}
        </div>

        <div className="grid-scroll" ref={scrollRef} tabIndex={0} aria-label="Accounts table, scrollable">
          <table className="grid" style={{ width: totalWidth }} aria-rowcount={rows.length + 1}>
            <thead>
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id} aria-rowindex={1}>
                  {hg.headers.map((header) => {
                    const sortable = header.column.getCanSort();
                    const dir = header.column.getIsSorted();
                    const align = header.column.columnDef.meta?.align;
                    return (
                      <th
                        key={header.id}
                        style={{ width: header.getSize() }}
                        className={align === 'right' ? 'right' : undefined}
                        aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : sortable ? 'none' : undefined}
                      >
                        {sortable ? (
                          <button type="button" className="sort" onClick={header.column.getToggleSortingHandler()}>
                            {flexRender(header.column.columnDef.header, header.getContext())}
                            <SortIcon dir={dir} />
                            {dir && sorting.length > 1 && <span className="sort-index">{header.column.getSortIndex() + 1}</span>}
                          </button>
                        ) : (
                          flexRender(header.column.columnDef.header, header.getContext())
                        )}
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody style={{ height: virtualizer.getTotalSize() }}>
              {items.map((vr) => {
                const row = rows[vr.index];
                return (
                  <tr
                    key={row.id}
                    data-index={vr.index}
                    aria-rowindex={vr.index + 2}
                    className={row.getIsSelected() ? 'selected' : undefined}
                    style={{ transform: `translateY(${vr.start}px)`, height: vr.size }}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <td
                        key={cell.id}
                        style={{ width: cell.column.getSize() }}
                        className={cell.column.columnDef.meta?.align === 'right' ? 'right' : undefined}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length === 0 && <p className="empty">No accounts match your filters.</p>}
        </div>
      </main>
    </div>
  );
}
