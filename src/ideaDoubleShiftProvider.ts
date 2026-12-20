import * as vscode from 'vscode';

export type SearchTab = 'all' | 'classes' | 'files' | 'symbols' | 'actions' | 'text';
export type ResultKind = 'file' | 'symbol' | 'action' | 'text';

export interface SearchResult {
	kind: ResultKind;
	label: string;
	description?: string;
	detail?: string;
	uri?: vscode.Uri;
	range?: vscode.Range;
	command?: string;
}

interface CachedFiles {
	expiresAt: number;
	files: vscode.Uri[];
}

const FILE_CACHE_TTL_MS = 30_000;
const FILE_CACHE_MAX_ENTRIES = 2;
const MAX_TEXT_FILE_BYTES = 1_048_576;
const MAX_TEXT_SCAN_BYTES = 33_554_432;

export class ideaDoubleShiftProvider implements vscode.Disposable {
	private readonly fileCache = new Map<boolean, CachedFiles>();
	private readonly disposables: vscode.Disposable[] = [];
	private cachedCommands: { expiresAt: number; commands: string[] } | undefined;
	private searchSessionActive = false;

	constructor() {
		this.disposables.push(
			vscode.workspace.onDidCreateFiles(() => this.invalidateFiles()),
			vscode.workspace.onDidDeleteFiles(() => this.invalidateFiles()),
			vscode.workspace.onDidRenameFiles(() => this.invalidateFiles()),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (
					event.affectsConfiguration('files.exclude') ||
					event.affectsConfiguration('search.exclude') ||
					event.affectsConfiguration('search.useIgnoreFiles')
				) {
					this.invalidateFiles();
				}
			})
		);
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

		const normalizedQuery = query.trim();
		if (tab === 'actions') {
			return this.searchActions(normalizedQuery, token);
		}
		if (tab === 'text') {
			return normalizedQuery
				? this.searchText(normalizedQuery, includeNonProjectItems, token)
				: [];
		}
		if (!normalizedQuery) {
			if (tab === 'all' || tab === 'files') {
				return this.recentOpenFiles();
			}
			return [];
		}

		switch (tab) {
			case 'files':
				return this.searchFiles(normalizedQuery, includeNonProjectItems, token);
			case 'symbols':
				return this.searchSymbols(normalizedQuery, token, false);
			case 'classes':
				return this.searchSymbols(normalizedQuery, token, true);
			case 'all': {
				if (normalizedQuery.startsWith('/')) {
					return this.searchActions(normalizedQuery.slice(1).trim(), token);
				}
				const [files, symbols, actions] = await Promise.all([
					this.searchFiles(normalizedQuery, includeNonProjectItems, token),
					this.searchSymbols(normalizedQuery, token, false),
					this.searchActions(normalizedQuery, token)
				]);
				return this.limit([...files, ...symbols, ...actions]);
			}
		}
	}

	beginSearchSession(): void {
		this.searchSessionActive = true;
		this.fileCache.clear();
		this.cachedCommands = undefined;
	}

	endSearchSession(): void {
		this.searchSessionActive = false;
		this.fileCache.clear();
		this.cachedCommands = undefined;
	}

	dispose(): void {
		this.disposables.forEach((disposable) => disposable.dispose());
		this.fileCache.clear();
	}

	private async searchFiles(
		query: string,
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken
	): Promise<SearchResult[]> {
		const files = await this.getFiles(includeNonProjectItems, token);
		return files
			.filter((uri) => matches(query, vscode.workspace.asRelativePath(uri)))
			.slice(0, this.maxResults)
			.map((uri) => ({
				kind: 'file',
				label: `$(file) ${vscode.workspace.asRelativePath(uri)}`,
				description: this.workspaceFolderName(uri),
				uri
			}));
	}

	private async searchSymbols(
		query: string,
		token: vscode.CancellationToken,
		classesOnly: boolean
	): Promise<SearchResult[]> {
		const symbols = await vscode.commands.executeCommand<
			vscode.SymbolInformation[]
		>('vscode.executeWorkspaceSymbolProvider', query);
		if (token.isCancellationRequested || !symbols) {
			return [];
		}

		return this.limit(
			symbols
				.filter((symbol) => !classesOnly || isClassKind(symbol.kind))
				.filter((symbol) => matches(query, `${symbol.name} ${symbol.containerName ?? ''}`))
				.map((symbol) => {
					const uri = symbol.location.uri;
					const range = symbol.location.range;
					const container = symbol.containerName || vscode.workspace.asRelativePath(uri);

					return {
						kind: 'symbol' as const,
						label: `${symbolIcon(symbol.kind)} ${symbol.name}`,
						description: container,
						detail: vscode.workspace.asRelativePath(uri),
						uri,
						range
					};
				})
		);
	}

	private async searchActions(query: string, token: vscode.CancellationToken): Promise<SearchResult[]> {
		const commands = await this.getCommands();
		if (token.isCancellationRequested) {
			return [];
		}

		return commands
			.filter((command) => !query || matches(query, command))
			.slice(0, this.maxResults)
			.map((command) => ({
				kind: 'action',
				label: `$(gear) ${command}`,
				command
			}));
	}

	private async searchText(
		query: string,
		includeNonProjectItems: boolean,
		token: vscode.CancellationToken
	): Promise<SearchResult[]> {
		const results: SearchResult[] = [];
		const files = await this.getFiles(includeNonProjectItems, token);
		let nextFile = 0;
		let scannedBytes = 0;
		const worker = async (): Promise<void> => {
			while (!token.isCancellationRequested && results.length < this.maxResults) {
				const fileIndex = nextFile++;
				if (fileIndex >= files.length) {
					return;
				}

				const uri = files[fileIndex];
				const stat = await vscode.workspace.fs.stat(uri);
				if (token.isCancellationRequested || stat.size > MAX_TEXT_FILE_BYTES) {
					continue;
				}
				if (scannedBytes + stat.size > MAX_TEXT_SCAN_BYTES) {
					return;
				}
				scannedBytes += stat.size;
				const bytes = await vscode.workspace.fs.readFile(uri);
				if (token.isCancellationRequested || bytes.includes(0)) {
					continue;
				}

				const contents = Buffer.from(bytes).toString('utf8');
				const lines = contents.split(/\r?\n/);
				for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
					if (token.isCancellationRequested || results.length >= this.maxResults) {
						return;
					}
					const line = lines[lineNumber];
					const matchIndex = line.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
					if (matchIndex < 0) {
						continue;
					}

					const range = new vscode.Range(
						lineNumber,
						matchIndex,
						lineNumber,
						matchIndex + query.length
					);
					const preview = line.trim().slice(0, 240);
					results.push({
						kind: 'text',
						label: `$(search) ${preview || vscode.workspace.asRelativePath(uri)}`,
						description: `${vscode.workspace.asRelativePath(uri)}:${lineNumber + 1}`,
						uri,
						range
					});
				}
			}
		};

		await Promise.all(Array.from({ length: Math.min(8, files.length) }, () => worker()));

		return results;
	}

	private async getFiles(includeNonProjectItems: boolean, token: vscode.CancellationToken): Promise<vscode.Uri[]> {
		const cached = this.fileCache.get(includeNonProjectItems);
		if (cached && (this.searchSessionActive || cached.expiresAt > Date.now())) {
			return cached.files;
		}

		const maxResults = this.maxResults;
		const files = await vscode.workspace.findFiles(
			'**/*',
			includeNonProjectItems ? '**/.git/**' : undefined,
			maxResults,
			token
		);
		if (!token.isCancellationRequested) {
			this.fileCache.set(includeNonProjectItems, {
				files,
				expiresAt: Date.now() + FILE_CACHE_TTL_MS
			});
			while (this.fileCache.size > FILE_CACHE_MAX_ENTRIES) {
				const oldestKey = this.fileCache.keys().next().value as boolean | undefined;
				if (oldestKey === undefined) {
					break;
				}
				this.fileCache.delete(oldestKey);
			}
		}
		return files;
	}

	private async getCommands(): Promise<string[]> {
		if (
			this.cachedCommands &&
			(this.searchSessionActive || this.cachedCommands.expiresAt > Date.now())
		) {
			return this.cachedCommands.commands;
		}
		const commands = await vscode.commands.getCommands(true);
		this.cachedCommands = {
			commands: commands.sort((left, right) => left.localeCompare(right)),
			expiresAt: Date.now() + FILE_CACHE_TTL_MS
		};
		return this.cachedCommands.commands;
	}

	private get maxResults(): number {
		return vscode.workspace.getConfiguration('ideaDoubleShift').get<number>('maxResults', 1000);
	}

	private workspaceFolderName(uri: vscode.Uri): string | undefined {
		return vscode.workspace.getWorkspaceFolder(uri)?.name;
	}

	private recentOpenFiles(): SearchResult[] {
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
			const uris = tab.input instanceof vscode.TabInputText
				? [tab.input.uri]
				: tab.input instanceof vscode.TabInputTextDiff
					? [tab.input.modified, tab.input.original]
					: [];
			for (const uri of uris) {
				if (seen.has(uri.toString())) {
					continue;
				}
				seen.add(uri.toString());
				results.push({
					kind: 'file',
					label: `$(file) ${vscode.workspace.asRelativePath(uri)}`,
					description: tab.label,
					uri
				});
				if (results.length >= this.maxResults) {
					return results;
				}
			}
		}

		return results;
	}

	private invalidateFiles(): void {
		if (!this.searchSessionActive) {
			this.fileCache.clear();
		}
	}

	private limit(results: SearchResult[]): SearchResult[] {
		return results.slice(0, this.maxResults);
	}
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
			return '$(symbol-class)';
		case vscode.SymbolKind.Method:
		case vscode.SymbolKind.Function:
		case vscode.SymbolKind.Constructor:
			return '$(symbol-method)';
		default:
			return '$(symbol-misc)';
	}
}

function matches(query: string, candidate: string): boolean {
	const normalizedQuery = query.toLocaleLowerCase();
	const normalizedCandidate = candidate.toLocaleLowerCase();
	if (!normalizedQuery) {
		return true;
	}
	if (normalizedCandidate.includes(normalizedQuery)) {
		return true;
	}

	let queryIndex = 0;
	for (const character of normalizedCandidate) {
		if (character === normalizedQuery[queryIndex]) {
			queryIndex += 1;
			if (queryIndex === normalizedQuery.length) {
				return true;
			}
		}
	}
	return false;
}
