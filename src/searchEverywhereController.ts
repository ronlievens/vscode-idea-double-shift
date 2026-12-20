import * as vscode from 'vscode';
import { SearchProvider, SearchResult, SearchTab } from './searchProvider';
import { parseSearchPrefix } from './searchPrefix';
import { readSettings } from './settings';

const TABS: Array<{ id: SearchTab; title: string }> = [
	{ id: 'all', title: 'All' },
	{ id: 'classes', title: 'Classes' },
	{ id: 'files', title: 'Files' },
	{ id: 'symbols', title: 'Symbols' },
	{ id: 'actions', title: 'Actions' },
	{ id: 'text', title: 'Text' }
];

const TAB_ICONS: Record<SearchTab, string> = {
	all: 'search',
	classes: 'symbol-class',
	files: 'file',
	symbols: 'symbol-method',
	actions: 'gear',
	text: 'regex'
};

const OPEN_TO_SIDE_BUTTON: vscode.QuickInputButton = {
	iconPath: new vscode.ThemeIcon('split-horizontal'),
	tooltip: 'Open In Right Split (Alt+Enter)'
};

interface SearchQuickPickItem extends vscode.QuickPickItem {
	result: SearchResult;
}

export class SearchEverywhereController implements vscode.Disposable {
	private quickPick: vscode.QuickPick<SearchQuickPickItem> | undefined;
	private currentTab: SearchTab = 'all';
	private includeNonProjectItems = readSettings().includeNonProjectItems;
	private debounceTimer: ReturnType<typeof setTimeout> | undefined;
	private searchToken: vscode.CancellationTokenSource | undefined;
	private searchGeneration = 0;
	private pendingSearch: Promise<void> | undefined;
	private updatingValue = false;
	private readonly configurationListener: vscode.Disposable;

	constructor(private readonly provider: SearchProvider) {
		// Keep the in-memory flag in sync when the setting is edited while VS Code is running.
		this.configurationListener = vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('ideaDoubleShift.includeNonProjectItems')) {
				this.applyIncludeNonProjectItems(readSettings().includeNonProjectItems);
			}
		});
	}

	open(): void {
		if (this.quickPick) {
			this.quickPick.value = '';
			this.quickPick.show();
			this.scheduleSearch(true);
			return;
		}

		this.provider.beginSearchSession();
		this.provider.prefetchFiles(this.includeNonProjectItems);

		const quickPick = vscode.window.createQuickPick<SearchQuickPickItem>();
		this.quickPick = quickPick;
		// Results are filtered and ranked by the provider; the built-in filter is only used for highlighting.
		quickPick.matchOnDescription = true;
		quickPick.matchOnDetail = true;
		this.updateTitle();

		quickPick.onDidChangeValue(() => {
			if (this.updatingValue) {
				return;
			}
			const prefix = parseSearchPrefix(quickPick.value);
			if (prefix) {
				this.currentTab = prefix.tab;
				this.updateTitle();
				this.updatingValue = true;
				quickPick.value = prefix.query;
				this.updatingValue = false;
			}
			this.scheduleSearch();
		});
		quickPick.onDidAccept(() => void this.openActive(vscode.ViewColumn.Active));
		quickPick.onDidTriggerButton((button) => {
			const index = quickPick.buttons.indexOf(button);
			if (index >= 0 && index < TABS.length) {
				this.currentTab = TABS[index].id;
				this.updateTitle();
				this.scheduleSearch(true);
			} else if (index === TABS.length) {
				this.toggleNonProjectItems();
			}
		});
		quickPick.onDidTriggerItemButton((event) => void this.openResult(event.item.result, vscode.ViewColumn.Beside));
		quickPick.onDidHide(() => {
			if (this.quickPick === quickPick) {
				this.disposeQuickPick();
			}
		});

		void vscode.commands.executeCommand('setContext', 'ideaDoubleShift.active', true);
		void vscode.commands.executeCommand('setContext', 'ideaDoubleShift.isOpen', true);
		quickPick.show();
		this.scheduleSearch(true);
	}

	nextTab(): void {
		this.moveTab(1);
	}

	previousTab(): void {
		this.moveTab(-1);
	}

	toggleNonProjectItems(): void {
		const value = !this.includeNonProjectItems;
		this.applyIncludeNonProjectItems(value);
		void vscode.workspace
			.getConfiguration('ideaDoubleShift')
			.update('includeNonProjectItems', value, vscode.ConfigurationTarget.Global)
			.then(undefined, (error: unknown) => {
				void vscode.window.showErrorMessage(`Could not save Double Shift setting: ${errorMessage(error)}`);
			});
	}

	openSelectedBeside(): void {
		void this.openActive(vscode.ViewColumn.Beside);
	}

	dispose(): void {
		this.configurationListener.dispose();
		this.disposeQuickPick();
	}

	private moveTab(step: number): void {
		if (!this.quickPick) {
			return;
		}
		const index = TABS.findIndex((tab) => tab.id === this.currentTab);
		this.currentTab = TABS[(index + step + TABS.length) % TABS.length].id;
		this.updateTitle();
		this.scheduleSearch(true);
	}

	private applyIncludeNonProjectItems(value: boolean): void {
		if (this.includeNonProjectItems === value) {
			return;
		}
		this.includeNonProjectItems = value;
		if (this.quickPick) {
			this.updateTitle();
			this.provider.prefetchFiles(value);
			this.scheduleSearch(true);
		}
	}

	private updateTitle(): void {
		if (!this.quickPick) {
			return;
		}
		this.quickPick.title = undefined;
		this.quickPick.buttons = [
			...TABS.map((tab) => ({
				iconPath: new vscode.ThemeIcon(
					TAB_ICONS[tab.id],
					tab.id === this.currentTab ? new vscode.ThemeColor('focusBorder') : undefined
				),
				tooltip: `${tab.title} (${tab.id === 'all' ? 'Tab to cycle' : 'Tab or ' + tabPrefix(tab.id)})`
			})),
			{
				iconPath: new vscode.ThemeIcon('filter'),
				tooltip: `Include non-project items: ${this.includeNonProjectItems ? 'ON' : 'OFF'}`
			}
		];
		const activeTitle = TABS.find((tab) => tab.id === this.currentTab)?.title ?? 'All';
		this.quickPick.placeholder =
			`Search ${activeTitle}... (Tab to switch, / actions, @ symbols, # classes, ? text, f: files)`;
	}

	/** Searches after the debounce delay, or right away for events that are not typing (open, tab switch, toggle). */
	private scheduleSearch(immediate = false): void {
		if (!this.quickPick) {
			return;
		}
		this.searchGeneration += 1;
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		this.searchToken?.cancel();

		if (immediate) {
			void this.runSearch();
			return;
		}
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = undefined;
			void this.runSearch();
		}, readSettings().debounceMs);
	}

	private runSearch(): Promise<void> {
		const search = this.performSearch();
		this.pendingSearch = search;
		return search;
	}

	private async performSearch(): Promise<void> {
		const quickPick = this.quickPick;
		if (!quickPick) {
			return;
		}

		this.searchToken?.cancel();
		const generation = ++this.searchGeneration;
		const tokenSource = new vscode.CancellationTokenSource();
		this.searchToken = tokenSource;
		quickPick.busy = true;
		try {
			const results = await this.provider.search(
				this.currentTab,
				quickPick.value,
				this.includeNonProjectItems,
				tokenSource.token
			);
			if (this.isCurrent(generation, quickPick)) {
				quickPick.items = results.map((result) => toQuickPickItem(result));
				if (quickPick.items.length > 0) {
					quickPick.activeItems = [quickPick.items[0]];
				}
			}
		} catch (error) {
			if (this.isCurrent(generation, quickPick)) {
				void vscode.window.showErrorMessage(`Double Shift failed: ${errorMessage(error)}`);
			}
		} finally {
			if (this.isCurrent(generation, quickPick)) {
				quickPick.busy = false;
			}
			tokenSource.dispose();
		}
	}

	private isCurrent(generation: number, quickPick: vscode.QuickPick<SearchQuickPickItem>): boolean {
		return generation === this.searchGeneration && this.quickPick === quickPick;
	}

	/** Makes sure the shown items belong to the current query: Enter right after typing must not open a stale result. */
	private async flushSearch(): Promise<void> {
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
			void this.runSearch();
		}
		await this.pendingSearch;
	}

	private async openActive(viewColumn: vscode.ViewColumn): Promise<void> {
		await this.flushSearch();
		const item = this.quickPick?.activeItems[0] ?? this.quickPick?.items[0];
		if (item) {
			await this.openResult(item.result, viewColumn);
		}
	}

	private async openResult(result: SearchResult, viewColumn: vscode.ViewColumn): Promise<void> {
		if (viewColumn === vscode.ViewColumn.Beside && !result.uri) {
			return;
		}
		this.quickPick?.hide();
		try {
			if (result.kind === 'action' && result.command) {
				await vscode.commands.executeCommand(result.command);
				return;
			}
			if (!result.uri) {
				return;
			}
			const document = await vscode.workspace.openTextDocument(result.uri);
			await vscode.window.showTextDocument(document, {
				viewColumn,
				selection: result.range,
				preserveFocus: false,
				preview: false
			});
		} catch (error) {
			void vscode.window.showErrorMessage(`Could not open Double Shift result: ${errorMessage(error)}`);
		}
	}

	private disposeQuickPick(): void {
		this.clearSearch();
		const quickPick = this.quickPick;
		this.quickPick = undefined;
		quickPick?.dispose();
		this.provider.endSearchSession();
		void vscode.commands.executeCommand('setContext', 'ideaDoubleShift.active', false);
		void vscode.commands.executeCommand('setContext', 'ideaDoubleShift.isOpen', false);
	}

	private clearSearch(): void {
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		this.searchToken?.cancel();
		this.searchToken = undefined;
		this.pendingSearch = undefined;
		this.searchGeneration += 1;
	}
}

function tabPrefix(tab: SearchTab): string {
	switch (tab) {
		case 'all':
			return 'all';
		case 'classes':
			return '#';
		case 'files':
			return 'f:';
		case 'symbols':
			return '@';
		case 'actions':
			return '/';
		case 'text':
			return '?';
	}
}

function toQuickPickItem(result: SearchResult): SearchQuickPickItem {
	return {
		label: escapeIcons(result.label),
		description: result.description === undefined ? undefined : escapeIcons(result.description),
		detail: result.detail === undefined ? undefined : escapeIcons(result.detail),
		iconPath: new vscode.ThemeIcon(result.icon),
		// The provider already filtered and ranked; keep items the built-in filter would otherwise hide.
		alwaysShow: true,
		buttons: result.uri ? [OPEN_TO_SIDE_BUTTON] : undefined,
		result
	};
}

/** Labels render `$(name)` as a codicon; file content or paths containing that text must stay literal. */
function escapeIcons(text: string): string {
	return text.replace(/\$\(/g, () => '\\$(');
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
