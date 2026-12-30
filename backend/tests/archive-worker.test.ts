import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runArchive } from '../src/modules/archive/worker';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('returns false when no work is available', async () => {
  globalThis.fetch = Object.assign(async () => new Response(null, { status: 204 }), { preconnect: originalFetch.preconnect })
  expect(await runArchive({ url: 'https://coordinator.test', token: 'secret', root: '/not-used', signal: new AbortController().signal })).toBe(false);
});

test('writes a verified ZIP, uploads it and completes the lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  const content = Buffer.from('hello');
  const digest = createHash('sha256').update(content).digest('hex');
  let archive = Buffer.alloc(0);
  let proof: { bytes: number; digest: string } | undefined;
  globalThis.fetch = (async (request, init) => {
    const url = String(request);
    expect(init?.redirect).toBe('error');
    if (url.endsWith('/archive/claim')) return Response.json({ lease: 'lease', count: 2, totalBytes: 10 });
    if (url.endsWith('/archive/input')) {
      expect((init?.headers as Record<string, string>)['x-transfer-lease']).toBe('lease');
      return Response.json({ name: '../hello.txt', url: 'https://storage.test/input', bytes: 5, digest, etag: '"etag"' });
    }
    if (url.endsWith('/input')) {
      expect((init?.headers as Record<string, string>)['if-match']).toBe('"etag"');
      return new Response(content, { headers: { ETag: '"etag"' } });
    }
    if (url.endsWith('/archive/sign')) {
      proof = JSON.parse(String(init?.body));
      return Response.json({ url: 'https://storage.test/output', headers: {} });
    }
    if (url.endsWith('/output')) {
      const chunks: Buffer[] = [];
      for await (const chunk of init?.body as unknown as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
      archive = Buffer.concat(chunks);
      return new Response(null, { status: 200 });
    }
    if (url.endsWith('/archive/complete')) {
      expect(JSON.parse(String(init?.body))).toEqual(proof);
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected request');
  }) as typeof fetch;
  try {
    expect(await runArchive({ url: 'https://coordinator.test', token: 'secret', root, signal: new AbortController().signal })).toBe(true);
    expect(proof).toEqual({ bytes: archive.length, digest: createHash('sha256').update(archive).digest('hex') });
    expect(archive.includes(Buffer.from('hello.txt'))).toBe(true);
    expect(archive.includes(Buffer.from('hello.txt (2)'))).toBe(true);
    expect(archive.includes(Buffer.from('../'))).toBe(false);
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    expect(archive.readUInt32LE(archive.length - 22)).toBe(0x06054b50);
    expect(await readdir(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('releases and cleans up on verification failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  let released = false;
  globalThis.fetch = (async (request) => {
    const url = String(request);
    if (url.endsWith('/archive/claim')) return Response.json({ lease: 'lease', count: 1, totalBytes: 1 });
    if (url.endsWith('/archive/input')) return Response.json({ name: 'a', url: 'https://storage.test/input', bytes: 1, digest: '0'.repeat(64), etag: '"etag"' });
    if (url.endsWith('/input')) return new Response('x', { headers: { ETag: '"etag"' } });
    if (url.endsWith('/archive/release')) { released = true; return new Response(null, { status: 204 }); }
    throw new Error('Unexpected request');
  }) as typeof fetch;
  try {
    await expect(runArchive({ url: 'https://coordinator.test', token: 'secret', root, signal: new AbortController().signal })).rejects.toThrow('Archive processing failed');
    expect(released).toBe(true);
    expect(await readdir(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
