// Liquid zoo: a Preact island (client:load) on /blog. Its DOM is owned and
// re-rendered by Preact on every keystroke, inside otherwise static HTML.
import { useMemo, useState } from 'preact/hooks';

interface PostSummary {
	id: string;
	title: string;
	description: string;
	date: string;
}

export default function PostSearch({ posts }: { posts: PostSummary[] }) {
	const [query, setQuery] = useState('');
	const matches = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return [];
		return posts.filter((p) => `${p.title} ${p.description}`.toLowerCase().includes(q));
	}, [query, posts]);

	return (
		<div class="post-search" data-island="post-search">
			<label for="post-search-input">Search posts</label>
			<input
				id="post-search-input"
				type="search"
				placeholder={`Filter ${posts.length} posts by title or description`}
				value={query}
				onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
			/>
			{query.trim() && (
				<p class="post-search-count" aria-live="polite">
					{matches.length} {matches.length === 1 ? 'match' : 'matches'}
				</p>
			)}
			{matches.length > 0 && (
				<ol class="post-search-results">
					{matches.map((p) => (
						<li key={p.id}>
							<a href={`/blog/${p.id}/`}>{p.title}</a>
							<span class="post-search-date">{p.date}</span>
							<p>{p.description}</p>
						</li>
					))}
				</ol>
			)}
		</div>
	);
}
