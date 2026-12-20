import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMatcher, NO_MATCH } from '../matcher';

const files = [
	'src/searchEverywhereController.ts',
	'src/searchProvider.ts',
	'src/extension.ts',
	'docs/search-notes.md'
];

function rank(query: string, candidates: string[]): string[] {
	const score = createMatcher(query);
	return candidates
		.map((path) => ({ path, score: score(path.slice(path.lastIndexOf('/') + 1), path) }))
		.filter((entry) => entry.score !== NO_MATCH)
		.sort((left, right) => right.score - left.score)
		.map((entry) => entry.path);
}

test('empty query matches everything with a neutral score', () => {
	assert.equal(createMatcher('  ')('anything'), 0);
});

test('non-matching candidates are rejected', () => {
	assert.equal(createMatcher('zzz')('extension.ts', 'src/extension.ts'), NO_MATCH);
});

test('file name matches rank above path-only matches', () => {
	assert.deepEqual(rank('search', files).slice(0, 2), [
		'src/searchEverywhereController.ts',
		'src/searchProvider.ts'
	]);
	assert.equal(rank('src/', files).includes('docs/search-notes.md'), false);
});

test('exact name beats prefix beats substring', () => {
	const ranked = rank('extension.ts', ['a/myextension.ts', 'a/extension.ts.bak', 'a/extension.ts']);
	assert.equal(ranked[0], 'a/extension.ts');
});

test('camel-case initials match', () => {
	assert.equal(rank('sec', files)[0], 'src/searchEverywhereController.ts');
});

test('every whitespace-separated token has to match, in any order', () => {
	assert.deepEqual(rank('controller search', files), ['src/searchEverywhereController.ts']);
	assert.deepEqual(rank('ts src', ['lib/b.js', 'src/a.ts']), ['src/a.ts']);
});

test('path queries match against the full path', () => {
	assert.deepEqual(rank('src/ext', files), ['src/extension.ts']);
});

test('subsequence is the last resort', () => {
	assert.deepEqual(rank('sprv', files), ['src/searchProvider.ts']);
});
