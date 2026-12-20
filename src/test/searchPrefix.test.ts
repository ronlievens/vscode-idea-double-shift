import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSearchPrefix } from '../searchPrefix';

test('parses each supported search prefix and removes it from the query', () => {
	assert.deepEqual(parseSearchPrefix('/ terminal'), { tab: 'actions', query: 'terminal' });
	assert.deepEqual(parseSearchPrefix('@ User'), { tab: 'symbols', query: 'User' });
	assert.deepEqual(parseSearchPrefix('# User'), { tab: 'classes', query: 'User' });
	assert.deepEqual(parseSearchPrefix('? matching text'), { tab: 'text', query: 'matching text' });
	assert.deepEqual(parseSearchPrefix('f: app.ts'), { tab: 'files', query: 'app.ts' });
});

test('recognizes bare prefixes and leaves ordinary queries unchanged', () => {
	assert.deepEqual(parseSearchPrefix('/'), { tab: 'actions', query: '' });
	assert.deepEqual(parseSearchPrefix('  #'), { tab: 'classes', query: '' });
	assert.equal(parseSearchPrefix('User'), undefined);
});
