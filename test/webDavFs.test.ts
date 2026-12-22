import assert from 'node:assert/strict';
import { test } from 'node:test';
import type * as vscode from 'vscode';
import { RoutingFs } from '../src/routingFs';
import { WebDavFs } from '../src/webDavFs';
import { item, mockFetch, multistatus, reply } from './helpers';
import { settings, Uri } from './vscodeStub';

const OLD = 'Mon, 01 Jan 2024 00:00:00 GMT';
const NEW = 'Tue, 02 Jan 2024 00:00:00 GMT';
const save = { create: true, overwrite: true };
const content = new Uint8Array([1]);

const uri = (path: string) =>
  Uri.from({ scheme: 'bifrost-webdav', authority: 'l', path }) as unknown as vscode.Uri;
const open = () => new WebDavFs('https://dav.example/dav', 'u', 'p');
const code = (expected: string) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, expected);
  return true;
};

test('caches metadata of files that were not opened', async () => {
  const sent = mockFetch(() => multistatus(item('/dav/a')));
  const fs = open();
  await fs.stat(uri('/a'));
  await fs.stat(uri('/a'));
  assert.equal(sent.length, 1);
});

test('shows remote changes to opened files at once, also after a rename', async () => {
  let modified = OLD;
  mockFetch((r) => {
    if (r.method === 'GET') return new Response('x');
    if (r.method === 'MOVE') return reply(201);
    return multistatus(item('/dav/d/a', { modified }));
  });
  const fs = open();
  await fs.stat(uri('/d/a'));
  await fs.readFile(uri('/d/a'));
  modified = NEW;
  assert.equal((await fs.stat(uri('/d/a'))).mtime, Date.parse(NEW));

  await fs.rename(uri('/d'), uri('/e'), { overwrite: false });
  modified = OLD;
  await fs.stat(uri('/e/a'));
  modified = NEW;
  assert.equal((await fs.stat(uri('/e/a'))).mtime, Date.parse(NEW));
});

test('a slow answer from before a change does not enter the cache', async () => {
  let release = () => {};
  const slow = new Promise<void>((resolve) => (release = resolve));
  let listings = 0;
  mockFetch(async (r) => {
    if (r.method === 'MKCOL') return reply(201);
    listings += 1;
    if (listings > 1) {
      return multistatus(item('/dav/', { dir: true }), item('/dav/new/', { dir: true }));
    }
    await slow;
    return multistatus(item('/dav/', { dir: true }));
  });
  const fs = open();
  const before = fs.readDirectory(uri('/'));
  await fs.createDirectory(uri('/new'));
  release();
  assert.deepEqual(await before, []);
  assert.deepEqual(await fs.readDirectory(uri('/')), [['new', 2]]);
});

test('drops the cache when a change fails, because it may have been applied', async () => {
  const sent = mockFetch((r) =>
    r.method === 'DELETE' ? reply(500) : multistatus(item('/dav/a')),
  );
  const fs = open();
  await fs.stat(uri('/a'));
  await assert.rejects(async () => fs.delete(uri('/a'), { recursive: true }));
  await fs.stat(uri('/a'));
  assert.equal(sent.filter((r) => r.method === 'PROPFIND').length, 2);
});

test('does not save when it is unknown whether the file exists', async () => {
  const sent = mockFetch(() => reply(500));
  await assert.rejects(open().writeFile(uri('/a'), content, save));
  assert.deepEqual(sent.map((r) => r.method), ['PROPFIND']);
});

test('maps errors to what happened', async () => {
  const fs = open();
  mockFetch(() => reply(405));
  await assert.rejects(fs.createDirectory(uri('/a')), code('FileExists'));
  mockFetch(() => reply(409));
  await assert.rejects(fs.createDirectory(uri('/a/b')), /409.*parent folder/);
  mockFetch(() => reply(401));
  await assert.rejects(fs.readFile(uri('/a')), code('NoPermissions'));
  mockFetch(() => reply(412));
  await assert.rejects(
    fs.rename(uri('/a'), uri('/b'), { overwrite: false }),
    code('FileExists'),
  );
  mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(fs.stat(uri('/a')), code('Unavailable'));
});

test('requests wait for a connection attempt that is still running', async () => {
  settings.set('bifrostWebdav.servers', []);
  mockFetch(() => multistatus(item('/dav/a')));
  const routing = new RoutingFs();
  await assert.rejects(routing.stat(uri('/a')), code('Unavailable'));

  let connected = () => {};
  const attempt = new Promise<void>((resolve) => (connected = resolve));
  routing.trackMount('l', attempt.then(() => routing.set('l', open())));
  const stat = routing.stat(uri('/a'));
  connected();
  assert.equal((await stat).type, 1);

  routing.trackMount('x', Promise.reject(new Error('refused')));
  await routing.waitForMount('x');
});
