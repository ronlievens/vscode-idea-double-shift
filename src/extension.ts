import * as vscode from 'vscode';
import { SearchEverywhereController } from './searchEverywhereController';
import { SearchProvider } from './searchProvider';

export function activate(context: vscode.ExtensionContext): void {
	const provider = new SearchProvider();
	const controller = new SearchEverywhereController(provider);

	context.subscriptions.push(
		provider,
		controller,
		vscode.commands.registerCommand('ideaDoubleShift.open', () => controller.open()),
		vscode.commands.registerCommand('ideaDoubleShift.nextTab', () => controller.nextTab()),
		vscode.commands.registerCommand('ideaDoubleShift.prevTab', () => controller.previousTab()),
		vscode.commands.registerCommand('ideaDoubleShift.previousTab', () => controller.previousTab()),
		vscode.commands.registerCommand('ideaDoubleShift.openToSide', () => controller.openSelectedBeside()),
		vscode.commands.registerCommand('ideaDoubleShift.toggleNonProjectItems', () =>
			controller.toggleNonProjectItems()
		)
	);
}

export function deactivate(): void {}
