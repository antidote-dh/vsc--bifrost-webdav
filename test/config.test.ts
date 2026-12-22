import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type * as vscode from 'vscode';
import {
  addServer,
  getPassword,
  labelFromUri,
  listServers,
  needsInsecureHttpConsent,
  removeServer,
  rootUriFor,
  ServerCfg,
  setPassword,
} from '../src/config';
import { baseUrlProblem, isUnencryptedRemote } from '../src/serverUrl';
import { settings } from './vscodeStub';

const server = (patch: Partial<ServerCfg> = {}): ServerCfg => ({
  label: 'Production',
  baseUrl: 'https://dav.example/dav',
  rootPath: '/db',
  username: 'admin',
  ...patch,
});

function secretStorage() {
  const values = new Map<string, string>();
  const storage = {
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => void values.set(key, value),
    delete: async (key: string) => void values.delete(key),
  } as unknown as vscode.SecretStorage;
  return { values, storage };
}

/** What VS Code makes of a URI when it saves and reopens a workspace. */
function reopened(uri: vscode.Uri): vscode.Uri {
  const [, scheme, authority, path] = /^([^:]+):\/\/([^/]*)(.*)$/.exec(uri.toString())!;
  return { scheme, authority, path } as unknown as vscode.Uri;
}

beforeEach(() => settings.set('bifrostWebdav.servers', []));

test('a password is only used for the server it was entered for', async () => {
  const { storage } = secretStorage();
  await setPassword(storage, server(), 'secret');
  assert.equal(await getPassword(storage, server()), 'secret');
  assert.equal(await getPassword(storage, server({ rootPath: '/x' })), 'secret');
  for (const other of [
    { baseUrl: 'https://evil.example/dav' },
    { baseUrl: 'http://dav.example/dav' },
    { username: 'guest' },
    { label: 'Other' },
  ]) {
    assert.equal(await getPassword(storage, server(other)), undefined);
  }
});

test('passwords from version 1.0.0 move to the new key', async () => {
  const { storage, values } = secretStorage();
  values.set('bifrost-webdav.pass.Production', 'secret');
  assert.equal(await getPassword(storage, server()), 'secret');
  assert.equal(values.has('bifrost-webdav.pass.Production'), false);
  assert.equal(await getPassword(storage, server()), 'secret');
});

test('removing a server deletes its password', async () => {
  const { storage, values } = secretStorage();
  await addServer(server());
  await setPassword(storage, server(), 'secret');
  await removeServer(server(), storage);
  assert.equal(values.size, 0);
  assert.deepEqual(listServers(), []);
});

test('labels survive reopening the workspace', async () => {
  for (const label of ['Production', 'localhost:8080', 'My Server', 'Xab', 'žluťoučký']) {
    settings.set('bifrostWebdav.servers', [server({ label })]);
    assert.equal(labelFromUri(reopened(rootUriFor(server({ label })))), label);
  }
});

test('labels that differ only in case stay separate', async () => {
  settings.set('bifrostWebdav.servers', [
    server({ label: 'prod' }),
    server({ label: 'Prod' }),
  ]);
  for (const label of ['prod', 'Prod']) {
    assert.equal(labelFromUri(reopened(rootUriFor(server({ label })))), label);
  }
  await assert.rejects(addServer(server({ label: 'PROD' })));
});

test('ignores broken entries but does not delete them', async () => {
  settings.set('bifrostWebdav.servers', [{ label: 'half' }, null]);
  assert.deepEqual(listServers(), []);
  await addServer(server());
  assert.equal((settings.get('bifrostWebdav.servers') as unknown[]).length, 3);
});

test('base URLs', () => {
  assert.equal(baseUrlProblem('https://dav.example/dav'), undefined);
  assert.match(baseUrlProblem('https://u:p@dav.example/')!, /password/);
  assert.ok(baseUrlProblem('ftp://dav.example/'));
  assert.ok(baseUrlProblem('nonsense'));

  for (const host of ['localhost:8080', '127.0.0.1', '[::1]:8080']) {
    assert.equal(isUnencryptedRemote(`http://${host}/exist/webdav`), false);
  }
  for (const host of ['dav.example', '127.0.0.1.evil.example', '10.0.0.5']) {
    assert.equal(isUnencryptedRemote(`http://${host}/`), true);
  }
});

test('asks before sending a password over http', () => {
  const http = { baseUrl: 'http://dav.example/' };
  assert.equal(needsInsecureHttpConsent(server()), false);
  assert.equal(needsInsecureHttpConsent(server(http)), true);
  assert.equal(needsInsecureHttpConsent(server({ ...http, username: '' })), false);
  assert.equal(
    needsInsecureHttpConsent(server({ ...http, allowInsecureHttp: true })),
    false,
  );
});
