import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api.js';
import { CHANNEL_LABELS, countryName, cx, money, shortDate, clock } from '../format.js';
import StatusBadge from '../components/StatusBadge.jsx';
import { IconArrowLeft, IconTruck } from '../components/Icons.jsx';
import ui from '../components/ui.module.css';
import s from './OrderDetail.module.css';

export default function OrderDetail() {
  const { id } = useParams();
  const [order, setOrder] = useState(null);
  const [error, setError] = useState(null);
  const [shipping, setShipping] = useState(false);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    let alive = true;
    setOrder(null);
    setError(null);
    api.order(id).then((o) => alive && setOrder(o)).catch((e) => alive && setError(e));
    return () => { alive = false; };
  }, [id]);

  async function markShipped() {
    setShipping(true);
    setActionError('');
    try {
      setOrder(await api.ship(id));
    } catch (e) {
      setActionError(e.message);
    } finally {
      setShipping(false);
    }
  }

  const back = (
    <Link to="/orders" className={s.back}>
      <IconArrowLeft width={16} height={16} />
      Back to orders
    </Link>
  );

  if (error) {
    return (
      <div className={s.page}>
        {back}
        <div className={cx(ui.card, ui.notice)}>
          <h2>{error.status === 404 ? 'Order not found' : 'Something went wrong'}</h2>
          <p>{error.status === 404 ? `There is no order with id ${id}.` : error.message}</p>
        </div>
      </div>
    );
  }

  if (!order) {
    return (
      <div className={s.page}>
        {back}
        <div className={cx(ui.card, ui.notice)}>Loading order…</div>
      </div>
    );
  }

  const units = order.items.reduce((n, it) => n + it.qty, 0);

  return (
    <div className={s.page}>
      {back}

      <section className={cx(ui.card, s.hero)}>
        <div className={s.heroMain}>
          <div className={s.heroTitle}>
            <h2 className={s.orderId}>{order.id}</h2>
            <StatusBadge status={order.status} />
          </div>
          <p className={s.heroMeta}>
            Placed {shortDate(order.createdAt)} at {clock(order.createdAt)} UTC · {CHANNEL_LABELS[order.channel] || order.channel} order · {order.currency}
          </p>
        </div>
        <div className={s.heroAside}>
          <div className={s.heroTotal}>
            <span>Order total</span>
            <strong>{money(order.amount)}</strong>
          </div>
          {order.status !== 'shipped' && (
            <button type="button" className={ui.button} onClick={markShipped} disabled={shipping}>
              <IconTruck width={16} height={16} />
              Mark as shipped
            </button>
          )}
        </div>
      </section>
      {actionError && <p className={s.error} role="alert">{actionError}</p>}

      <div className={s.grid}>
        <section className={cx(ui.card, s.customer)}>
          <header className={ui.cardHeader}><h3 className={ui.cardTitle}>Customer</h3></header>
          <dl className={s.fields}>
            <div><dt>Name</dt><dd>{order.customer.name}</dd></div>
            <div><dt>Email</dt><dd><a href={`mailto:${order.customer.email}`} className={ui.link}>{order.customer.email}</a></dd></div>
            <div><dt>Company</dt><dd>{order.customer.company}</dd></div>
            <div><dt>Country</dt><dd>{countryName(order.country)}</dd></div>
          </dl>
        </section>

        <section className={cx(ui.card, s.items)}>
          <header className={ui.cardHeader}>
            <h3 className={ui.cardTitle}>Items</h3>
            <span className={s.muted}>{order.items.length} lines · {units} units</span>
          </header>
          <table className={ui.dataTable}>
            <thead>
              <tr>
                <th>Item</th>
                <th>SKU</th>
                <th className={ui.num}>Qty</th>
                <th className={ui.num}>Price</th>
                <th className={ui.num}>Line total</th>
              </tr>
            </thead>
            <tbody>
              {order.items.map((it, i) => (
                <tr key={`${it.sku}-${i}`}>
                  <td className={ui.strong}>{it.name}</td>
                  <td className={ui.mono}>{it.sku}</td>
                  <td className={ui.num}>{it.qty}</td>
                  <td className={ui.num}>{money(it.price)}</td>
                  <td className={cx(ui.num, ui.strong)}>{money(it.qty * it.price)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className={s.totalRow}>
                <td colSpan={4}>Total</td>
                <td className={ui.num}>{money(order.amount)}</td>
              </tr>
            </tfoot>
          </table>
        </section>
      </div>
    </div>
  );
}
