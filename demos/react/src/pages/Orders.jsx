import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api } from '../api.js';
import { V2 } from '../version.js';
import { CHANNEL_LABELS, STATUS_OPTIONS, cx, money, pluralOrders, shortDate, sortOrders } from '../format.js';
import StatusBadge from '../components/StatusBadge.jsx';
import { IconSearch } from '../components/Icons.jsx';
import ui from '../components/ui.module.css';
import s from './Orders.module.css';

const COL = {
  id: { key: 'id', label: 'Order' },
  customer: { key: 'customer', label: 'Customer' },
  status: { key: 'status', label: 'Status' },
  channel: { key: 'channel', label: 'Channel' },
  createdAt: { key: 'createdAt', label: 'Date' },
  amount: { key: 'amount', label: 'Amount', numeric: true },
};
// Version 2: "Amount" is renamed "Total" and moves to the 3rd column.
const COLUMNS = V2
  ? [COL.id, COL.customer, { ...COL.amount, label: 'Total' }, COL.status, COL.channel, COL.createdAt]
  : [COL.id, COL.customer, COL.status, COL.channel, COL.createdAt, COL.amount];

function Cell({ col, order }) {
  switch (col.key) {
    case 'id':
      return (
        <td className={cx(ui.strong, ui.mono)}>
          <Link to={`/orders/${order.id}`} className={s.idLink} onClick={(e) => e.stopPropagation()}>{order.id}</Link>
        </td>
      );
    case 'customer':
      return <td className={ui.strong}>{order.customer.name}</td>;
    case 'status':
      return <td><StatusBadge status={order.status} /></td>;
    case 'channel':
      return <td>{CHANNEL_LABELS[order.channel] || order.channel}</td>;
    case 'createdAt':
      return <td>{shortDate(order.createdAt)}</td>;
    case 'amount':
      return <td className={cx(ui.num, ui.strong)}>{money(order.amount)}</td>;
    default:
      return <td />;
  }
}

export default function Orders() {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [sort, setSort] = useState({ key: 'createdAt', dir: 'desc' });

  // Fetch on load and whenever the filters change.
  useEffect(() => {
    let alive = true;
    api.orders({ status, q: q.trim() })
      .then((d) => { if (alive) { setData(d); setError(''); } })
      .catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [q, status]);

  const rows = useMemo(() => (data ? sortOrders(data.orders, sort.key, sort.dir) : []), [data, sort]);

  const onSort = (key) =>
    setSort((cur) => (cur.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));

  const placeholder = V2 ? 'Find an order' : 'Search orders';
  const searchInput = (
    <input
      type="search"
      className={V2 ? s.findInput : s.search}
      placeholder={placeholder}
      aria-label={placeholder}
      value={q}
      onChange={(e) => setQ(e.target.value)}
    />
  );
  const statusSelect = (
    <select className={s.statusSelect} aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
      {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );

  const table = (
    <table className={cx(ui.dataTable, V2 ? s.ledger : s.table)}>
      <thead>
        <tr>
          {COLUMNS.map((col) => {
            const active = sort.key === col.key;
            return (
              <th
                key={col.key}
                className={cx(s.sortable, col.numeric && ui.num, active && (sort.dir === 'asc' ? s.asc : s.desc))}
                aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                onClick={() => onSort(col.key)}
              >
                {col.label}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {!data && !error && <tr><td colSpan={COLUMNS.length} className={ui.empty}>Loading orders…</td></tr>}
        {error && <tr><td colSpan={COLUMNS.length} className={ui.empty}>Could not load orders: {error}</td></tr>}
        {data && rows.length === 0 && (
          <tr><td colSpan={COLUMNS.length} className={ui.empty}>No orders match your filters.</td></tr>
        )}
        {rows.map((o) => (
          <tr
            key={o.id}
            className={cx(ui.clickRow, V2 ? s.ledgerRow : s.row)}
            onClick={() => navigate(`/orders/${o.id}`)}
          >
            {COLUMNS.map((col) => <Cell key={col.key} col={col} order={o} />)}
          </tr>
        ))}
      </tbody>
    </table>
  );

  const count = pluralOrders(data ? rows.length : 0);

  if (V2) {
    return (
      <div className={s.page}>
        <section className={cx(ui.card, s.ordersPanel)}>
          <div className={s.filterBar}>
            <label className={s.findField}>
              <IconSearch width={16} height={16} />
              {searchInput}
            </label>
            {statusSelect}
          </div>
          <div className={s.panelScroll}>{table}</div>
          <div className={s.panelFooter}>{count}</div>
        </section>
      </div>
    );
  }

  return (
    <div className={s.page}>
      <div className={s.toolbar}>
        <div className={s.searchWrap}>
          <IconSearch width={16} height={16} />
          {searchInput}
        </div>
        {statusSelect}
      </div>
      <div className={cx(ui.card, s.tableCard)}>
        {table}
        <div className={s.tableFooter}>{count}</div>
      </div>
    </div>
  );
}
