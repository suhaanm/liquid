import { useEffect, useRef, useState } from 'react';
import { useOutletContext } from 'react-router';
import { cx } from '../format.js';
import ui from '../components/ui.module.css';
import s from './Settings.module.css';

const TIMEZONES = [
  ['UTC', 'UTC'],
  ['Europe/London', 'London (GMT)'],
  ['Europe/Berlin', 'Berlin (CET)'],
  ['America/New_York', 'New York (ET)'],
  ['America/Los_Angeles', 'Los Angeles (PT)'],
  ['Asia/Kolkata', 'Kolkata (IST)'],
  ['Asia/Tokyo', 'Tokyo (JST)'],
];

export default function Settings() {
  const { user } = useOutletContext();
  const [displayName, setDisplayName] = useState('');
  const [touched, setTouched] = useState(false);
  const [notifications, setNotifications] = useState(true);
  const [timezone, setTimezone] = useState('UTC');
  const [saved, setSaved] = useState(false);
  const timer = useRef(null);

  useEffect(() => {
    if (user && !touched) setDisplayName(user.name);
  }, [user, touched]);

  useEffect(() => () => clearTimeout(timer.current), []);

  function onSubmit(e) {
    e.preventDefault();
    setSaved(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaved(false), 2000);
  }

  return (
    <form className={cx(ui.card, s.form)} onSubmit={onSubmit}>
      <header className={ui.cardHeader}>
        <div>
          <h2 className={ui.cardTitle}>Profile & preferences</h2>
          <p className={s.sub}>How you appear to teammates and how Ops Desk contacts you.</p>
        </div>
      </header>

      <div className={s.rows}>
        <div className={s.row}>
          <label htmlFor="displayName" className={s.label}>Display name</label>
          <input
            id="displayName"
            name="displayName"
            className={s.input}
            value={displayName}
            onChange={(e) => { setTouched(true); setDisplayName(e.target.value); }}
          />
        </div>

        <div className={s.row}>
          <span className={s.label}>Notifications</span>
          <label className={s.check}>
            <input
              type="checkbox"
              name="emailNotifications"
              checked={notifications}
              onChange={(e) => setNotifications(e.target.checked)}
            />
            <span>
              Email notifications
              <small>Daily digest of new and refunded orders.</small>
            </span>
          </label>
        </div>

        <div className={s.row}>
          <label htmlFor="timezone" className={s.label}>Timezone</label>
          <select id="timezone" name="timezone" className={s.input} value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            {TIMEZONES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      </div>

      <footer className={s.actions}>
        <button type="submit" className={cx(ui.button, saved && ui.buttonSuccess)}>
          {saved ? 'Saved' : 'Save'}
        </button>
      </footer>
    </form>
  );
}
