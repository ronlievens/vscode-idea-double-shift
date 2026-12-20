import * as vscode from 'vscode';
import { createMatcher, NO_MATCH } from './matcher';
import { readSettings } from './settings';

export type SearchTab = 'all' | 'classes' | 'files' | 'symbols' | 'actions' | 'text';
export type ResultKind = 'file' | 'symbol' | 'action' | 'text';

export interface SearchResult {
	kind: ResultKind;
	label: string;
	description?: string;
	detail?: string;
	/** Codicon id without the `$(...)` wrapper. */
	icon: string;
	uri?: vscode.Uri;
	range?: vscode.Range;
	command?: string;
}

interface IndexedFile {
	uri: vscode.Uri;
	/** Workspace-relative path (includes the folder name in multi-root workspaces). */
	path: string;
	name: string;
	dir: string;
}

interface Ranked<T> {
	item: T;
	score: number;
}

const MAX_TEXT_FILE_BYTES = 1_048_576;
const MAX_TEXT_SCAN_BYTES = 33_554_432;
const TEXT_SEARCH_WORKERS = 8;
/** In the All tab every source is capped, so files cannot crowd out symbols and actions. */
const ALL_TAB_SECTION_LIMIT = 50;

/**
 * Runs the actual searches. The file list and command list are indexed once per search session
 * (while the dialog is open) so typing does not trigger a new workspace scan per keystroke.
 */
export class SearchProvider implements vscode.Disposable {
	private readonly fileIndex = new Map<boolean, Promise<IndexedFile[]>>();
	private commandList: Promise<string[]> | undefined;
	private sessionCancellation: vscode.CancellationTokenSource | undefined;

	beginSearchSession(): void {
		this.endSearchSession();
		this.sessionCancellation = new vscode.CancellationTokenSource();
	}

	endSearchSession(): void {
		this.sessionCancellation?.cancel();
		this.sessionCancellation?.dispose();
		this.sessionCancellation = undefined;
		this.fileIndex.clear();
		this.commandList = undefined;
	}

	/** Starts indexing in the background so the first query does not have to wait for it. */
	prefetchFiles(includeNonProjectItems: boolean): void {
		this.getFiles(includeNonProjectItems).catch(() => undefined);
	}

	dispose(): void {
		this.endSearchSession();
	}

	async search(
		tab: SearchTab,
		query: string,
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken
	): Promise<SearchResult[]> {
		if (token.isCancellationRequested) {
			return [];
		}

		const text = query.trim();
		const { maxResults } = readSettings();
		switch (tab) {
			case 'actions':
				return this.searchActions(text, token, maxResults);
			case 'text':
				return text ? this.searchText(text, includeNonProjectItems, token, maxResults) : [];
			case 'files':
				return text
					? this.searchFiles(text, includeNonProjectItems, token, maxResults)
					: this.recentOpenFiles(maxResults);
			case 'symbols':
				return text ? this.searchSymbols(text, token, false, maxResults) : [];
			case 'classes':
				return text ? this.searchSymbols(text, token, true, maxResults) : [];
			case 'all':
				return text
					? this.searchAll(text, includeNonProjectItems, token, maxResults)
					: this.recentOpenFiles(maxResults);
		}
	}

	private async searchAll(
		query: string,
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken,
		maxResults: number
	): Promise<SearchResult[]> {
		if (query.startsWith('/')) {
			return this.searchActions(query.slice(1).trim(), token, maxResults);
		}

		const limit = Math.min(maxResults, ALL_TAB_SECTION_LIMIT);
		const settled = await Promise.allSettled([
			this.searchFiles(query, includeNonProjectItems, token, limit),
			this.searchSymbols(query, token, false, limit),
			this.searchActions(query, token, limit)
		]);

		// A failing source (for example a crashing language server) must not hide the other results.
		const sections = settled.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
		const failure = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
		if (failure && sections.length === 0) {
			throw failure.reason;
		}
		return sections.flat();
	}

	private async searchFiles(
		query: string,
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken,
		limit: number
	): Promise<SearchResult[]> {
		const files = await this.getFiles(includeNonProjectItems);
		if (token.isCancellationRequested) {
			return [];
		}

		const score = createMatcher(query);
		const ranked: Array<Ranked<IndexedFile>> = [];
		for (const file of files) {
			const fileScore = score(file.name, file.path);
			if (fileScore !== NO_MATCH) {
				ranked.push({ item: file, score: fileScore });
			}
		}
		ranked.sort(
			(left, right) =>
				right.score - left.score ||
				left.item.path.length - right.item.path.length ||
				(left.item.path < right.item.path ? -1 : 1)
		);
		return ranked.slice(0, limit).map(({ item }) => fileResult(item));
	}

	private async searchSymbols(
		query: string,
		token: vscode.CancellationToken,
		classesOnly: boolean,
		limit: number
	): Promise<SearchResult[]> {
		const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
			'vscode.executeWorkspaceSymbolProvider',
			query
		);
		if (token.isCancellationRequested || !symbols) {
			return [];
		}

		const score = createMatcher(query);
		const ranked: Array<Ranked<vscode.SymbolInformation>> = [];
		for (const symbol of symbols) {
			if (classesOnly && !isClassKind(symbol.kind)) {
				continue;
			}
			const symbolScore = score(symbol.name, `${symbol.containerName ?? ''} ${symbol.name}`);
			if (symbolScore !== NO_MATCH) {
				ranked.push({ item: symbol, score: symbolScore });
			}
		}
		ranked.sort((left, right) => right.score - left.score);

		return ranked.slice(0, limit).map(({ item: symbol }) => ({
			kind: 'symbol',
			icon: symbolIcon(symbol.kind),
			label: symbol.name,
			description: symbol.containerName || undefined,
			detail: `${vscode.workspace.asRelativePath(symbol.location.uri)}:${symbol.location.range.start.line + 1}`,
			uri: symbol.location.uri,
			range: symbol.location.range
		}));
	}

	private async searchActions(
		query: string,
		token: vscode.CancellationToken,
		limit: number
	): Promise<SearchResult[]> {
		const commands = await this.getCommands();
		if (token.isCancellationRequested) {
			return [];
		}

		let selected = commands;
		if (query) {
			const score = createMatcher(query);
			const ranked: Array<Ranked<string>> = [];
			for (const command of commands) {
				const commandScore = score(command);
				if (commandScore !== NO_MATCH) {
					ranked.push({ item: command, score: commandScore });
				}
			}
			ranked.sort((left, right) => right.score - left.score);
			selected = ranked.map(({ item }) => item);
		}

		return selected.slice(0, limit).map((command) => ({
			kind: 'action',
			icon: 'gear',
			label: command,
			command
		}));
	}

	private async searchText(
		query: string,
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken,
		limit: number
	): Promise<SearchResult[]> {
		const files = await this.getFiles(includeNonProjectItems);
		if (token.isCancellationRequested) {
			return [];
		}

		const needle = query.toLowerCase();
		// Matches are collected per file index so the output order does not depend on I/O timing.
		const perFile: SearchResult[][] = [];
		let nextFile = 0;
		let scannedBytes = 0;
		let matchCount = 0;

		const worker = async (): Promise<void> => {
			while (!token.isCancellationRequested && matchCount < limit) {
				const fileIndex = nextFile++;
				if (fileIndex >= files.length) {
					return;
				}

				const file = files[fileIndex];
				try {
					const stat = await vscode.workspace.fs.stat(file.uri);
					if (stat.size > MAX_TEXT_FILE_BYTES) {
						continue;
					}
					if (scannedBytes + stat.size > MAX_TEXT_SCAN_BYTES) {
						return;
					}
					scannedBytes += stat.size;
					const bytes = await vscode.workspace.fs.readFile(file.uri);
					if (bytes.includes(0)) {
						continue;
					}
					const matches = findLineMatches(bytes, file, needle, query.length, limit);
					if (matches.length > 0) {
						perFile[fileIndex] = matches;
						matchCount += matches.length;
					}
				} catch {
					// The file disappeared since indexing or cannot be read: skip it instead of failing the search.
				}
			}
		};

		await Promise.all(Array.from({ length: Math.min(TEXT_SEARCH_WORKERS, files.length) }, worker));
		return token.isCancellationRequested ? [] : perFile.flat().slice(0, limit);
	}

	private getFiles(includeNonProjectItems: boolean): Promise<IndexedFile[]> {
		const cached = this.fileIndex.get(includeNonProjectItems);
		if (cached) {
			return cached;
		}

		this.sessionCancellation ??= new vscode.CancellationTokenSource();
		const index = this.buildFileIndex(includeNonProjectItems, this.sessionCancellation.token);
		this.fileIndex.set(includeNonProjectItems, index);
		// Do not keep a failed index around, so the next query can try again.
		index.catch(() => {
			if (this.fileIndex.get(includeNonProjectItems) === index) {
				this.fileIndex.delete(includeNonProjectItems);
			}
		});
		return index;
	}

	private async buildFileIndex(
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken
	): Promise<IndexedFile[]> {
		const uris = await vscode.workspace.findFiles(
			'**/*',
			excludeGlob(includeNonProjectItems),
			readSettings().maxIndexedFiles,
			token
		);
		return uris.map(indexFile);
	}

	private getCommands(): Promise<string[]> {
		this.commandList ??= Promise.resolve(vscode.commands.getCommands(true)).then((commands) =>
			commands.sort((left, right) => left.localeCompare(right))
		);
		return this.commandList;
	}

	private recentOpenFiles(limit: number): SearchResult[] {
		const groups = vscode.window.tabGroups.all;
		const activeGroup = vscode.window.tabGroups.activeTabGroup;
		const tabs = [
			...(activeGroup.activeTab ? [activeGroup.activeTab] : []),
			...groups
				.filter((group) => group !== activeGroup)
				.flatMap((group) => (group.activeTab ? [group.activeTab] : [])),
			...groups.flatMap((group) => group.tabs.filter((tab) => tab !== group.activeTab))
		];
		const seen = new Set<string>();
		const results: SearchResult[] = [];

		for (const tab of tabs) {
			const uris =
				tab.input instanceof vscode.TabInputText
					? [tab.input.uri]
					: tab.input instanceof vscode.TabInputTextDiff
						? [tab.input.modified, tab.input.original]
						: [];
			for (const uri of uris) {
				const key = uri.toString();
				if (seen.has(key)) {
					continue;
				}
				seen.add(key);
				results.push(fileResult(indexFile(uri)));
				if (results.length >= limit) {
					return results;
				}
			}
		}

		return results;
	}
}

/**
 * `findFiles` only applies `files.exclude` by default and ignores `search.exclude`, so node_modules and
 * friends would flood the index. Build one exclude glob from both settings instead.
 */
function excludeGlob(includeNonProjectItems: boolean): string | undefined {
	if (includeNonProjectItems) {
		return '**/.git/**';
	}

	const patterns = new Set<string>();
	for (const section of ['files', 'search']) {
		const exclude = vscode.workspace
			.getConfiguration(section)
			.get<Record<string, boolean | { when?: string }>>('exclude', {});
		for (const [pattern, enabled] of Object.entries(exclude)) {
			// Entries with a `when` condition depend on sibling files and cannot be expressed as a glob.
			if (enabled === true) {
				patterns.add(pattern);
				patterns.add(`${pattern}/**`);
			}
		}
	}
	return patterns.size > 0 ? `{${[...patterns].join(',')}}` : undefined;
}

function indexFile(uri: vscode.Uri): IndexedFile {
	const path = vscode.workspace.asRelativePath(uri);
	const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
	return {
		uri,
		path,
		name: path.slice(separator + 1),
		dir: separator >= 0 ? path.slice(0, separator) : ''
	};
}

function fileResult(file: IndexedFile): SearchResult {
	return {
		kind: 'file',
		icon: 'file',
		label: file.name,
		description: file.dir || undefined,
		uri: file.uri
	};
}

function findLineMatches(
	bytes: Uint8Array,
	file: IndexedFile,
	needle: string,
	queryLength: number,
	limit: number
): SearchResult[] {
	const contents = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
	const lines = contents.split(/\r?\n/);
	const matches: SearchResult[] = [];

	for (let lineNumber = 0; lineNumber < lines.length && matches.length < limit; lineNumber += 1) {
		const line = lines[lineNumber];
		const matchIndex = line.toLowerCase().indexOf(needle);
		if (matchIndex < 0) {
			continue;
		}
		matches.push({
			kind: 'text',
			icon: 'search',
			label: line.trim().slice(0, 240),
			description: `${file.path}:${lineNumber + 1}`,
			uri: file.uri,
			range: new vscode.Range(lineNumber, matchIndex, lineNumber, matchIndex + queryLength)
		});
	}
	return matches;
}

function isClassKind(kind: vscode.SymbolKind): boolean {
	return (
		kind === vscode.SymbolKind.Class ||
		kind === vscode.SymbolKind.Interface ||
		kind === vscode.SymbolKind.Enum ||
		kind === vscode.SymbolKind.Struct
	);
}

function symbolIcon(kind: vscode.SymbolKind): string {
	switch (kind) {
		case vscode.SymbolKind.Class:
		case vscode.SymbolKind.Interface:
		case vscode.SymbolKind.Enum:
		case vscode.SymbolKind.Struct:
			return 'symbol-class';
		case vscode.SymbolKind.Method:
		case vscode.SymbolKind.Function:
		case vscode.SymbolKind.Constructor:
			return 'symbol-method';
		default:
			return 'symbol-misc';
	}
}
