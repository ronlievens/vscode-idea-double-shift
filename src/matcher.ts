/**
 * Scoring for Double Shift. Pure TypeScript (no `vscode` import) so it can be unit tested with plain Node.
 *
 * A query is split on whitespace; every token must match, otherwise the candidate is rejected.
 * Higher scores rank first.
 */

export const NO_MATCH = -1;

export type Matcher = (name: string, full?: string) => number;

/**
 * @param query Raw user query.
 * @returns A function scoring a candidate: `name` is the primary text (file name, symbol name),
 *          `full` the complete text (path, container + name) and defaults to `name`.
 */
export function createMatcher(query: string): Matcher {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);

	return (name, full = name) => {
		if (tokens.length === 0) {
			return 0;
		}
		const lowerName = name.toLowerCase();
		const lowerFull = full.toLowerCase();
		let initials: string | undefined;
		let total = 0;

		for (const token of tokens) {
			const score = scoreToken(token, lowerName, lowerFull, () => (initials ??= wordInitials(name)));
			if (score === NO_MATCH) {
				return NO_MATCH;
			}
			total += score;
		}
		return total;
	};
}

function scoreToken(token: string, name: string, full: string, initials: () => string): number {
	if (name === token) {
		return 1000;
	}

	const nameIndex = name.indexOf(token);
	if (nameIndex === 0) {
		return 800;
	}
	if (nameIndex > 0) {
		return isWordStart(name, nameIndex) ? 600 : 400;
	}

	// CamelHumps: "sec" matches SearchEverywhereController.
	if (initials().startsWith(token)) {
		return 700;
	}

	const fullIndex = full.indexOf(token);
	if (fullIndex >= 0) {
		return isWordStart(full, fullIndex) ? 300 : 200;
	}

	if (isSubsequence(token, name)) {
		return 100;
	}
	return isSubsequence(token, full) ? 20 : NO_MATCH;
}

/** First letter of each word: after a separator, or an uppercase letter following a lowercase one or digit. */
function wordInitials(text: string): string {
	let result = '';
	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		const previous = index > 0 ? text[index - 1] : '';
		const startsWord =
			index === 0 ||
			isSeparator(previous) ||
			(character !== character.toLowerCase() && previous === previous.toLowerCase());
		if (startsWord && !isSeparator(character)) {
			result += character.toLowerCase();
		}
	}
	return result;
}

function isWordStart(text: string, index: number): boolean {
	return index === 0 || isSeparator(text[index - 1]);
}

function isSeparator(character: string): boolean {
	return character === '/' || character === '\\' || character === '.' || character === '-' || character === '_' || character === ' ';
}

function isSubsequence(token: string, text: string): boolean {
	let tokenIndex = 0;
	for (const character of text) {
		if (character === token[tokenIndex]) {
			tokenIndex += 1;
			if (tokenIndex === token.length) {
				return true;
			}
		}
	}
	return false;
}
