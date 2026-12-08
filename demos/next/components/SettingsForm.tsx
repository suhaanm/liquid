'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckIcon } from './icons';

const TIMEZONES = [
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Kolkata',
  'Asia/Tokyo',
];

export default function SettingsForm({ defaultName }: { defaultName: string }) {
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaved(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaved(false), 2000);
  }

  return (
    <form onSubmit={onSubmit} className="max-w-2xl rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="border-b border-slate-100 px-6 py-5">
        <h2 className="text-base font-semibold text-slate-900">Profile and preferences</h2>
        <p className="mt-1 text-sm text-slate-500">How you appear to teammates and when we contact you.</p>
      </div>

      <div className="space-y-6 px-6 py-6">
        <div>
          <label htmlFor="displayName" className="block text-sm font-medium text-slate-700">
            Display name
          </label>
          <input
            id="displayName"
            name="displayName"
            type="text"
            defaultValue={defaultName}
            className="mt-1.5 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 shadow-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
          />
        </div>

        <div className="flex items-start gap-3">
          <input
            id="emailNotifications"
            name="emailNotifications"
            type="checkbox"
            defaultChecked
            className="mt-0.5 size-4 rounded border-slate-300 accent-indigo-600"
          />
          <div>
            <label htmlFor="emailNotifications" className="text-sm font-medium text-slate-700">
              Email notifications
            </label>
            <p className="text-sm text-slate-500">Get an email when an order needs your attention.</p>
          </div>
        </div>

        <div>
          <label htmlFor="timezone" className="block text-sm font-medium text-slate-700">
            Timezone
          </label>
          <select
            id="timezone"
            name="timezone"
            defaultValue="Europe/London"
            className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
          >
            {TIMEZONES.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex items-center justify-end gap-3 rounded-b-xl border-t border-slate-100 bg-slate-50 px-6 py-4">
        <button
          type="submit"
          className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white shadow-sm transition-colors ${
            saved ? 'bg-emerald-600' : 'bg-indigo-600 hover:bg-indigo-500'
          }`}
        >
          {saved && <CheckIcon className="size-4" />}
          {saved ? 'Saved' : 'Save'}
        </button>
      </div>
    </form>
  );
}
