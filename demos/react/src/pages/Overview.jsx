import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api } from '../api.js';
import { clock, money, shortDate, timeAgo, cx } from '../format.js';
import StatusBadge from '../components/StatusBadge.jsx';
import ui from '../components/ui.module.css';
import s from './Overview.module.css';

const POLL_MS = 5000;

export default function Overview() {
  const navigate = useNavigate();
  const [stats, setStats] = useState(null);
  const [recent, setRecent] = useState(null);
  const [activity, setActivity] = useState([]);
  const [polledAt, setPolledAt] = useState(Date.now());

  useEffect(() => {
    let alive = true;
    api.stats().then((d) => alive && setStats(d)).catch(() => {});
    api.orders().then((d) => alive && setRecent(d.orders.slice(0, 5))).catch(() => alive && setRecent([]));

    // Live activity feed: poll every 5 s; every poll replaces state, so the whole
    // Overview re-renders (relative timestamps update, new events slide in).
    const poll = () =>
      api.activity()
        .then((events) => { if (alive) { setActivity(events); setPolledAt(Date.now()); } })
        .catch(() => {});
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const cards = [
    { key: 'revenue', label: 'Revenue', value: stats && money(stats.revenue), hint: 'Excludes refunded orders', tone: s.toneIndigo },
    { key: 'pending', label: 'Pending', value: stats && stats.pending, hint: 'Waiting for payment', tone: s.toneAmber },
    { key: 'shipped', label: 'Shipped', value: stats && stats.shipped, hint: 'On their way or delivered', tone: s.toneGreen },
    { key: 'avg', label: 'Average order', value: stats && money(stats.avgOrder), hint: 'Per order, excluding refunds', tone: s.toneViolet },
  ];

  return (
    <div className={s.page}>
      <section className={s.stats} aria-label="Key figures">
        {cards.map((c) => (
          <article key={c.key} className={cx(ui.card, s.statCard)}>
            <span className={cx(s.statAccent, c.tone)} aria-hidden="true" />
            <h3 className={s.statLabel}>{c.label}</h3>
            <p className={s.statValue}>{c.value ?? '—'}</p>
            <p className={s.statHint}>{c.hint}</p>
          </article>
        ))}
      </section>

      <div className={s.columns}>
        <section className={cx(ui.card, s.recent)}>
          <header className={ui.cardHeader}>
            <h2 className={ui.cardTitle}>Recent orders</h2>
            <Link to="/orders" className={ui.link}>View all</Link>
          </header>
          <table className={ui.dataTable}>
            <thead>
              <tr>
                <th>Order</th>
                <th>Customer</th>
                <th>Status</th>
                <th>Date</th>
                <th className={ui.num}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {recent === null && (
                <tr><td colSpan={5} className={ui.empty}>Loading…</td></tr>
              )}
              {recent && recent.map((o) => (
                <tr key={o.id} className={ui.clickRow} onClick={() => navigate(`/orders/${o.id}`)}>
                  <td className={cx(ui.strong, ui.mono)}>{o.id}</td>
                  <td>{o.customer.name}</td>
                  <td><StatusBadge status={o.status} /></td>
                  <td>{shortDate(o.createdAt)}</td>
                  <td className={cx(ui.num, ui.strong)}>{money(o.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className={cx(ui.card, s.activity)}>
          <header className={ui.cardHeader}>
            <h2 className={ui.cardTitle}>Activity</h2>
            <span className={s.live}><span className={s.liveDot} />Live</span>
          </header>
          <ol className={s.feed}>
            {activity.length === 0 && <li className={s.feedEmpty}>Waiting for events…</li>}
            {activity.map((e) => (
              <li key={e.id} className={s.event}>
                <span className={s.eventDot} aria-hidden="true" />
                <div className={s.eventBody}>
                  <p className={s.eventText}>{e.text}</p>
                  <time className={s.eventTime} dateTime={e.at} title={`${shortDate(e.at)} ${clock(e.at)} UTC`}>
                    {timeAgo(e.at, polledAt)}
                  </time>
                </div>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}
