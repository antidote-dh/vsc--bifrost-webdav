<div align="center">
	<img src="resources/icon.png" alt="Bifröst WebDAV icon" width="128" height="128">
	<h1>Bifröst WebDAV</h1>
	<p>Browse, edit, and manage WebDAV servers directly from VS Code.</p>
</div>

## What It Does

Bifröst WebDAV adds WebDAV servers to VS Code as first-class file system roots. Connect to a saved server, open its remote path in the Explorer, edit files with normal VS Code editors, and disconnect without deleting the saved connection.

It is generic WebDAV. eXist-db works well through its WebDAV endpoint, but the extension is not tied to eXist-db.

## Features

- Save multiple WebDAV server connections.
- Store passwords securely with VS Code SecretStorage.
- Support anonymous and passwordless connections.
- Connect a remote WebDAV path as a workspace folder.
- Open a WebDAV server in a separate VS Code window.
- Disconnect from the current workspace without removing the saved server.
- Refresh connected WebDAV roots from the Explorer or Bifröst WebDAV view.
- Use readable server labels in VS Code's blue remote status item when the label is safe for a URI authority.
- Cache recent metadata and directory listings to reduce repeated WebDAV requests.

## Getting Started

Install the extension, then open the **Bifröst WebDAV** view from the Activity Bar.

1. Select **Add Server**.
2. Enter the WebDAV base URL.
3. Enter the remote path to open.
4. Enter a username, or leave it empty for anonymous access.
5. Enter a label. This is the friendly name shown in the Bifröst WebDAV view and, when possible, VS Code's blue remote status item.
6. Connect the server.

After a successful connection, Bifröst WebDAV adds the configured remote path to the Explorer, switches to the Explorer, reveals the mounted root, and shows a notification with a **Show Explorer** action.

## Connection Fields

Use the WebDAV base URL for the server endpoint and the remote path you want to open.

For a generic WebDAV account, the remote path is often `/`.

For local eXist-db, use:

- Base URL: `http://localhost:8080/exist/webdav`
- Remote path: `/db`

For anonymous access, leave the username empty. For a username with no password, leave the password prompt empty and press Enter.

## Commands

- **Bifröst WebDAV: Add Server** - create a saved WebDAV connection.
- **Bifröst WebDAV: Connect** - connect a saved server to the current workspace.
- **Bifröst WebDAV: Open Server in New Window** - open the remote path in a separate VS Code window.
- **Bifröst WebDAV: Disconnect** - remove the connected WebDAV folder from the current workspace while keeping the saved server.
- **Bifröst WebDAV: Remove Server** - delete the saved server and its stored password.
- **Bifröst WebDAV: Refresh** - invalidate cached WebDAV metadata and refresh the Explorer.

The Bifröst WebDAV Activity Bar view shows saved servers and their current connection state. Row actions change depending on whether a server is connected.

## Search Performance

VS Code's built-in workspace search crawls WebDAV folders through normal file system calls. On large remote trees this can be slow or time out because WebDAV has no generic indexed full-text search API.

Bifröst WebDAV keeps recent metadata and directory listings in memory, coalesces duplicate in-flight requests, and reuses HTTP connections in the desktop extension host. These optimizations speed up repeated Explorer and search traversal, but full-text search still has to read remote file contents unless the server provides its own search API.

For faster searches, connect to the smallest useful remote path, for example `/db/apps/my-project` instead of `/db`, or disconnect the WebDAV server from the current workspace before searching local files. The saved server remains available in the Bifröst WebDAV view and can be connected again later.

Cache duration can be adjusted with:

- `bifrostWebdav.cache.statTtlMs`
- `bifrostWebdav.cache.directoryTtlMs`

## Development

Install dependencies, then press `F5` in VS Code and choose **Run Extension**. VS Code runs `pnpm run build`, opens a new Extension Development Host window, and loads this extension from the workspace.

For iterative development, choose **Run Extension (watch)**. That starts `pnpm run watch` before launching the Extension Development Host so rebuilds happen when source files change.

After source changes rebuild, reload the Extension Development Host with **Developer: Reload Window**, or stop and restart the debug session. Rebuilds alone do not replace the already-loaded extension code.

## Packaging

The Marketplace icon is configured as `resources/icon.png` in `package.json`. It must be a square **128x128 PNG**. The existing `resources/bifrost.svg` is used for the VS Code Activity Bar and view icons.

Build an installable VSIX package:

```sh
pnpm install
pnpm run package
```

Install the generated `.vsix` locally with **Extensions: Install from VSIX...** in VS Code, or from the command line:

```sh
code --install-extension bifrost-webdav-1.0.0.vsix
```

Preview the files that will be included in the package:

```sh
pnpm run package:dry-run
```

Before publishing to the Visual Studio Marketplace, replace the placeholder `publisher` and `repository` values in `package.json`, update the copyright holder in `LICENSE`, create or select a Marketplace publisher, then publish with a Personal Access Token that can manage Marketplace extensions:

```sh
pnpm exec vsce login <publisher-id>
pnpm run publish
```

The package scripts run the esbuild bundle first and package the bundled `dist/` output with `--no-dependencies`.
