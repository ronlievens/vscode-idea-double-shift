import * as vscode from 'vscode';

export interface Settings {
	debounceMs: number;
	maxResults: number;
	maxIndexedFiles: number;
	includeNonProjectItems: boolean;
}

/** Reads the extension settings, clamped to the bounds declared in package.json. */
export function readSettings(): Settings {
	const configuration = vscode.workspace.getConfiguration('ideaDoubleShift');
	return {
		debounceMs: readNumber(configuration, 'debounceMs', 180, 0, 1000),
		maxResults: readNumber(configuration, 'maxResults', 1000, 50, 10_000),
		maxIndexedFiles: readNumber(configuration, 'maxIndexedFiles', 50_000, 1000, 500_000),
		includeNonProjectItems: configuration.get<boolean>('includeNonProjectItems', false)
	};
}

function readNumber(
	configuration: vscode.WorkspaceConfiguration,
	key: string,
	fallback: number,
	min: number,
	max: number
): number {
	const value = configuration.get<number>(key, fallback);
	return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}
