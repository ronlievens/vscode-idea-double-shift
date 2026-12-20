import type { SearchTab } from './searchProvider';

export interface SearchPrefix {
	tab: SearchTab;
	query: string;
}

const PREFIXES: Array<{ prefix: string; tab: SearchTab }> = [
	{ prefix: '/', tab: 'actions' },
	{ prefix: '@', tab: 'symbols' },
	{ prefix: '#', tab: 'classes' },
	{ prefix: '?', tab: 'text' },
	{ prefix: 'f:', tab: 'files' }
];

export function parseSearchPrefix(value: string): SearchPrefix | undefined {
	for (const { prefix, tab } of PREFIXES) {
		const match = new RegExp(`^\\s*${escapeRegExp(prefix)}\\s*`, 'i').exec(value);
		if (match) {
			return { tab, query: value.slice(match[0].length) };
		}
	}
	return undefined;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
