import { V2 } from '../version.js';
import { STATUS_LABELS, cx } from '../format.js';
import s from './StatusBadge.module.css';

// v1: <span class="badge pending">   v2: <mark class="pill pillPending">  (class names hashed by CSS Modules)
export default function StatusBadge({ status }) {
  const label = STATUS_LABELS[status] || status;
  if (V2) {
    const tone = { pending: s.pillPending, paid: s.pillPaid, shipped: s.pillShipped, refunded: s.pillRefunded }[status];
    return <mark className={cx(s.pill, tone)}>{label}</mark>;
  }
  return <span className={cx(s.badge, s[status])}>{label}</span>;
}
