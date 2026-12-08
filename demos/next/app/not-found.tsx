import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="mx-auto max-w-md rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm">
      <p className="text-sm font-semibold text-indigo-600">404</p>
      <h2 className="mt-2 text-xl font-semibold text-slate-900">We couldn&apos;t find that page</h2>
      <p className="mt-2 text-sm text-slate-500">The order may have been removed or the link is wrong.</p>
      <Link href="/orders" className="mt-6 inline-flex rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500">
        Back to orders
      </Link>
    </div>
  );
}
