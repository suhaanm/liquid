import { Link } from 'react-router';
import { cx } from '../format.js';
import ui from '../components/ui.module.css';

export default function NotFound() {
  return (
    <div className={cx(ui.card, ui.notice)}>
      <h2>Page not found</h2>
      <p>That page does not exist. <Link to="/" className={ui.link}>Go to Overview</Link></p>
    </div>
  );
}
