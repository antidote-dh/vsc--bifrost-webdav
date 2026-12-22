import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DavClient, DavError, DavErrorKind } from '../src/davClient';
import { item, mockFetch, MODIFIED, multistatus, reply } from './helpers';

function client(options: { baseUrl?: string; timeoutMs?: number } = {}): DavClient {
  return new DavClient({
    baseUrl: options.baseUrl ?? 'https://dav.example/dav',
    username: 'admin',
    password: '',
    timeoutMs: () => options.timeoutMs ?? 1000,
  });
}

function failsWith(kind: DavErrorKind, status?: number) {
  return (error: unknown) => {
    assert.ok(error instanceof DavError, String(error));
    assert.equal(error.kind, kind);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  };
}

const overwrite = { overwrite: true };
const content = new Uint8Array([104, 105]);

test('sends Basic credentials, also with an empty password', async () => {
  const sent = mockFetch(() => multistatus(item('/dav/a')));
  await client().stat('/a');
  assert.equal(sent[0].headers.get('authorization'), `Basic ${btoa('admin:')}`);
  assert.equal(sent[0].headers.get('depth'), '0');
});

test('encodes paths and refuses dot segments', async () => {
  const sent = mockFetch(() => reply(201));
  await client().write('/a b/100%/ü#?.xml', content, overwrite);
  assert.equal(sent[0].url, 'https://dav.example/dav/a%20b/100%25/%C3%BC%23%3F.xml');
  await assert.rejects(client().delete('/a/../b'), failsWith('protocol'));
  assert.equal(sent.length, 1);
});

test('reads properties of a file', async () => {
  mockFetch(() => multistatus(item('/dav/a', { size: 42 })));
  assert.deepEqual(await client().stat('/a'), {
    name: 'a',
    isDirectory: false,
    size: 42,
    mtime: Date.parse(MODIFIED),
  });
});

test('merges propstats and ignores the ones that are not found', async () => {
  mockFetch(() =>
    multistatus(`<D:response><D:href>/dav/d</D:href>
      <D:propstat><D:prop><D:getcontentlength/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
      <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
    </D:response>`),
  );
  const entry = await client().stat('/d');
  assert.equal(entry.isDirectory, true);
  assert.equal(entry.mtime, 0);
});

test('lists children without the collection itself', async () => {
  const sent = mockFetch(() =>
    multistatus(
      item('https://dav.example/dav/db/', { dir: true }),
      item('/dav/db/db/', { dir: true }),
      item('/dav/db/a%20&amp;%20b.xml'),
      item('/dav/db/100%.xml'),
    ),
  );
  const entries = await client().list('/db');
  assert.equal(sent[0].url, 'https://dav.example/dav/db/');
  assert.deepEqual(
    entries.map((e) => [e.name, e.isDirectory]),
    [['db', true], ['a & b.xml', false], ['100%.xml', false]],
  );
});

test('recognises the collection behind a proxy that rewrites paths', async () => {
  mockFetch(() =>
    multistatus(
      item('/exist/webdav/db/', { dir: true }),
      item('/exist/webdav/db/apps/', { dir: true }),
    ),
  );
  assert.deepEqual((await client().list('/db')).map((e) => e.name), ['apps']);

  mockFetch(() => multistatus(item('/exist/webdav/db/', { dir: true })));
  assert.deepEqual(await client().list('/db'), []);
});

test('drops names that could address another folder', async () => {
  mockFetch(() =>
    multistatus(
      item('/dav/db/', { dir: true }),
      item('/dav/db/%2E%2E'),
      item('/dav/db/x%2F..%2Fy'),
      item('/dav/db/ok'),
    ),
  );
  assert.deepEqual((await client().list('/db')).map((e) => e.name), ['ok']);
});

test('lists folders with thousands of escaped names', async () => {
  const names = Array.from({ length: 5000 }, (_, i) => item(`/dav/db/a&amp;${i}`));
  mockFetch(() => multistatus(item('/dav/db/', { dir: true }), ...names));
  assert.equal((await client().list('/db')).length, 5000);
});

test('rejects responses that are not WebDAV', async () => {
  for (const body of [
    '<!DOCTYPE html><html><body>Log in</body></html>',
    '<html><body>Log in</body></html>',
    '<!DOCTYPE x [<!ENTITY a "b">]><multistatus><response/></multistatus>',
    '',
  ]) {
    mockFetch(() => new Response(body, { status: 200 }));
    await assert.rejects(client().list('/db'), failsWith('protocol'));
  }
});

test('saves plain byte arrays', async () => {
  const sent = mockFetch(() => reply(204));
  await client().write('/a', content, overwrite);
  assert.equal(sent[0].method, 'PUT');
  assert.deepEqual(sent[0].body, content);
  assert.equal(sent[0].headers.has('if-none-match'), false);
});

test('refuses to overwrite when asked not to', async () => {
  const sent = mockFetch(() => reply(412));
  const keep = { overwrite: false };
  await assert.rejects(client().write('/a', content, keep), failsWith('http', 412));
  await assert.rejects(client().move('/a', '/b', keep), failsWith('http', 412));
  await assert.rejects(client().copy('/a', '/b', keep), failsWith('http', 412));
  assert.equal(sent[0].headers.get('if-none-match'), '*');
  assert.equal(sent[1].headers.get('overwrite'), 'F');
  assert.equal(sent[1].headers.get('destination'), 'https://dav.example/dav/b');
  assert.equal(sent[2].headers.get('overwrite'), 'F');
});

test('reports a change that only partly succeeded', async () => {
  mockFetch(() =>
    multistatus(
      '<D:response><D:href>/dav/d/x</D:href><D:status>HTTP/1.1 423 Locked</D:status></D:response>',
    ),
  );
  await assert.rejects(client().delete('/d'), failsWith('partial', 423));
});

test('does not treat a redirected save as saved', async () => {
  for (const status of [302, 303]) {
    const sent = mockFetch(() => reply(status, { location: '/login' }));
    await assert.rejects(client().write('/a', content, overwrite), failsWith('redirect'));
    assert.equal(sent.length, 1);
  }
});

test('never follows a redirect to another origin', async () => {
  for (const location of ['https://dav.example:8443/x', 'http://dav.example/dav/a', '//evil.example/']) {
    const sent = mockFetch(() => reply(302, { location }));
    await assert.rejects(client().read('/a'), failsWith('redirect'));
    assert.equal(sent.length, 1);
  }
});

test('follows a trailing slash redirect with the same method', async () => {
  const sent = mockFetch((request) =>
    request.url.endsWith('/') ? reply(204) : reply(301, { location: '/dav/d/' }),
  );
  await client().delete('/d');
  assert.deepEqual(sent.map((r) => r.method), ['DELETE', 'DELETE']);
});

test('stops at a redirect loop', async () => {
  mockFetch(() => reply(302, { location: '/dav/a' }));
  await assert.rejects(client().read('/a'), failsWith('redirect'));
});

test('gives up on a silent server', async () => {
  const sent = mockFetch(() => new Promise<Response>(() => {}));
  await assert.rejects(client({ timeoutMs: 20 }).stat('/a'), failsWith('timeout'));
  assert.equal(sent.length, 1);
});

test('repeats reads after a dropped connection, but never changes', async () => {
  let sent = mockFetch((_, index) => {
    if (index === 0) throw new TypeError('fetch failed');
    return new Response('hi');
  });
  assert.deepEqual(await client().read('/a'), content);
  assert.equal(sent.length, 2);

  sent = mockFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(client().write('/a', content, overwrite), failsWith('network'));
  assert.equal(sent.length, 1);
});
