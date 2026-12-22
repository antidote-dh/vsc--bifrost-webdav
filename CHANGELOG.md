# Changelog

## 1.1.0

This release makes saving safer and protects saved passwords better. Please read the upgrade notes, because some existing setups need a small change.

### Upgrade notes

- VS Code 1.96 or newer is required.
- Servers are only read from your user settings. If you defined servers in a workspace's settings, add them again with **Add Server**.
- If you connect to another machine over `http://` with a username, you are asked once to confirm that the password may be sent without encryption. Connections to `localhost` are not affected.
- Server addresses that contain a username or password, such as `https://user:password@example.org`, are no longer accepted. Remove them from the address and enter the password when asked.
- Redirects to another address are no longer followed. If you see an error about this and trust the new address, use it as the base URL.
- Usernames and passwords are sent as UTF-8. This only matters if they contain characters such as `ä` or `é`.

### Security

- A project you open can no longer redirect a saved password to another server.
- Saved passwords are tied to the server address, username and label they were entered for. Existing passwords are kept.
- Passwords and file contents are never sent to another address because of a redirect.
- The `webdav` library was replaced with a small built-in client. The extension now bundles 7 third-party packages instead of 31.

### Added

- The password is asked for again when the server rejects it. Passwords are only saved once the server has accepted them.
- `bifrostWebdav.requestTimeoutMs` sets how long to wait for a server that does not respond. The default is 60 seconds.
- A **Connect** button on the message shown when reconnecting to a server fails.

### Fixed

- Changes made on the server in the last minute could be overwritten without a warning.
- Saving could appear to succeed when the server had redirected the request, for example to a login page.
- Deleting, moving or copying a folder could appear to succeed when the server had completed only part of it.
- Renaming or copying could replace an existing file without asking.
- Saving failed in VS Code for the Web.
- A server that stopped responding could block a file or folder until the window was reloaded.
- Outdated file information could be shown after saving.
- Servers with capital letters in their label did not reconnect after reloading the window.
- Files opened at startup could fail with "Unavailable" while the server was still connecting.
- One unreachable server delayed reconnecting to the others.
- A single file name with invalid encoding made the whole folder unreadable.
- Folders could contain themselves when the server was behind a proxy that changes paths.
- Several error messages claimed that a file already existed when the cause was something else.

## 1.0.0

- Initial release.
