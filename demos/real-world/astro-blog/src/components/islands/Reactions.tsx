// Liquid zoo: a Preact island (client:visible) at the end of every post.
// Hydrates only when scrolled into view; counts persist in localStorage.
import { useEffect, useState } from 'preact/hooks';

const KINDS = ['Helpful', 'Insightful', 'Confusing'] as const;
type Kind = (typeof KINDS)[number];
type Counts = Record<Kind, number>;

export default function Reactions({ slug }: { slug: string }) {
	const key = `reactions:${slug}`;
	const [counts, setCounts] = useState<Counts>({ Helpful: 0, Insightful: 0, Confusing: 0 });
	const [picked, setPicked] = useState<Kind | null>(null);

	useEffect(() => {
		try {
			const saved = JSON.parse(localStorage.getItem(key) || 'null');
			if (saved) {
				setCounts(saved.counts);
				setPicked(saved.picked);
			}
		} catch {}
	}, [key]);

	const choose = (kind: Kind) => {
		const next = { ...counts };
		if (picked) next[picked] = Math.max(0, next[picked] - 1);
		const nextPicked = picked === kind ? null : kind;
		if (nextPicked) next[nextPicked] += 1;
		setCounts(next);
		setPicked(nextPicked);
		localStorage.setItem(key, JSON.stringify({ counts: next, picked: nextPicked }));
	};

	return (
		<section class="reactions" data-island="reactions" aria-label="Reactions">
			<h2>Was this post useful?</h2>
			<div class="reactions-buttons">
				{KINDS.map((kind) => (
					<button
						type="button"
						key={kind}
						aria-pressed={picked === kind}
						class={picked === kind ? 'picked' : ''}
						onClick={() => choose(kind)}
					>
						{kind} <span class="reaction-count">{counts[kind]}</span>
					</button>
				))}
			</div>
		</section>
	);
}
