'use client';

import { useEffect, useState } from 'react';
import { formatTime } from '@/lib/format';
import type { ActivityEvent } from '@/lib/types';

const POLL_MS = 5000;

export default function ActivityFeed({ initial }: { initial: ActivityEvent[] }) {
  const [events, setEvents] = useState(initial);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch('/api/activity', { cache: 'no-store' });
        if (res.ok && alive) setEvents(await res.json());
      } catch {
        // offline for a moment; try again on the next tick
      }
    };
    const timer = setInterval(poll, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  return (
    <section className="flex flex-col rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <h2 className="text-sm font-semibold text-slate-900">Activity</h2>
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500">
          <span className="relative flex size-2">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
          </span>
          Live
        </span>
      </div>
      <ul className="flex-1 divide-y divide-slate-100">
        {events.map((e) => (
          <li key={e.id} className="flex gap-3 px-5 py-3">
            <span className="mt-1.5 size-2 shrink-0 rounded-full bg-indigo-400 ring-4 ring-indigo-50" />
            <div className="min-w-0 flex-1">
              <p className="text-sm text-slate-700">{e.text}</p>
              <p className="mt-0.5 text-xs text-slate-400">
                <time dateTime={e.at}>{formatTime(e.at)} UTC</time>
              </p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
