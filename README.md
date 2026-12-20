<p align="center">
  <img src="./images/icon.png" width="128" alt="DS extension icon">
</p>

# IDEA Double Shift

Search files, symbols, classes, actions, and text across your workspace using
an IntelliJ-inspired **Double Shift** dialog that floats over the entire
VS Code workbench, above the editor, sidebar, panels, and terminal. It is a
native QuickPick overlay and does not open an editor tab.

## Usage

Press **Shift twice** to open Double Shift, or run **Double Shift: Open** from
the Command Palette. Assign a shortcut to `ideaDoubleShift.open` in Keyboard
Shortcuts to customize the opening shortcut.

The dialog has six search modes:

- **All** combines file, workspace symbol, and action results.
- **Classes** finds classes, interfaces, enums, and structs.
- **Files** searches workspace file names.
- **Symbols** searches workspace symbols.
- **Actions** searches registered VS Code commands.
- **Text** finds matching text in workspace files.

The floating QuickPick has no title text. Its title bar has six clickable
icon buttons for **All**, **Classes**, **Files**, **Symbols**, **Actions**, and
**Text**, plus a toggle button for **Include non-project items**. Press
**Tab** / **Shift+Tab** to move between modes, or start a query with `/`
(Actions), `@` (Symbols), `#` (Classes), `?` (Text), or `f:` (Files) to switch
modes. Press **Shift twice** again while the dialog is open to cycle to the
next mode; **Escape** or a click outside the dialog closes it. Open a result
beside the current editor with **Open In Right Split** or **Alt+Enter**.

Queries are split on spaces and every word has to match. File names rank above
other path matches, and camel-case initials work (`sec` finds
`SearchEverywhereController`).

### Non-project items

By default, files matched by `files.exclude` or `search.exclude` (for example
`node_modules`) are left out. The title-bar toggle button for **Include
non-project items** includes them. `.gitignore` files are not applied.

To change or disable Double Shift, open **Preferences: Open Keyboard
Shortcuts (JSON)**. Change the `"key"` values, or disable both bindings by
adding:

```json
[
  {
    "key": "shift shift",
    "command": "-ideaDoubleShift.open"
  },
  {
    "key": "shift shift",
    "command": "-ideaDoubleShift.nextTab"
  }
]
```

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `ideaDoubleShift.debounceMs` | `180` | Delay in milliseconds before searching after the query changes. |
| `ideaDoubleShift.maxResults` | `1000` | Maximum number of results shown per search. |
| `ideaDoubleShift.maxIndexedFiles` | `50000` | Maximum number of workspace files indexed for file and text search. |
| `ideaDoubleShift.includeNonProjectItems` | `false` | Include ignored and excluded files by default. The title-bar button updates this setting. |

Text search skips files larger than 1 MB and stops after scanning 32 MB.

## Requirements

- Visual Studio Code 1.85 or later
- Node.js and npm (to build the extension)

## Build

Run these commands from the repository root:

```sh
npm ci
npm run compile
```

The TypeScript extension is compiled to `out/`. Run `npm test` for the unit
tests, or press **F5** in VS Code to start an Extension Development Host.

## Install locally

Package and install the VSIX:

```sh
npx @vscode/vsce package --out idea-double-shift.vsix
code --install-extension idea-double-shift.vsix --force
```

Reload VS Code after installation.

## License

This project is distributed under the [MIT License](./LICENSE).
