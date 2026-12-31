import { afterEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import * as filesystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARCHIVE_OVERHEAD_BYTES } from '../src/modules/archive/zip-format';
import { cleanupArchiveScratch, runArchive } from '../src/modules/archive/worker';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('returns false when no work is available', async () => {
  globalThis.fetch = Object.assign(async () => new Response(null, { status: 204 }), { preconnect: originalFetch.preconnect })
  expect(await runArchive({ url: 'https://coordinator.test', token: 'secret', root: '/not-used', signal: new AbortController().signal })).toBe(false);
});

test.each([200, 412])('writes a verified ZIP and completes its lease after PUT status %i', async (putStatus) => {
  const root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  const content = Buffer.from('hello');
  const digest = createHash('sha256').update(content).digest('hex');
  let archive = Buffer.alloc(0);
  let proof: { bytes: number; digest: string } | undefined;
  let verified = false;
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
      return Response.json({ url: 'https://storage.test/output', headers: { 'if-none-match': '*' } });
    }
    if (url.endsWith('/output')) {
      const chunks: Buffer[] = [];
      for await (const chunk of init?.body as unknown as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
      archive = Buffer.concat(chunks);
      return new Response(null, { status: putStatus });
    }
    if (url.startsWith('https://storage.test/readback?')) {
      expect((init?.headers as Record<string, string>)['if-match']).toBe('"stored"');
      verified = true;
      return new Response(archive, { headers: { ETag: '"stored"', 'content-length': String(archive.length) } });
    }
    if (url.endsWith('/archive/complete')) {
      if (putStatus === 412) {
        if (verified) {
          expect(JSON.parse(String(init?.body))).toEqual({ ...proof, verifiedEtag: '"stored"' });
          return new Response(null, { status: 204 });
        }
        const ticket = JSON.stringify({ etag: '"stored"', url: 'https://storage.test/readback?X-Amz-SignedHeaders=if-match&X-Amz-Signature=test' });
        return new Response(ticket, { status: 202, headers: { 'content-length': String(ticket.length) } });
      }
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
    expect(verified).toBe(putStatus === 412);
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

test('bounds concurrent input grants and refreshes a stale signed grant before fetching its source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  const count = 6;
  const bytes = Array.from({ length: count }, (_, index) => Buffer.from(String(index)));
  const digests = bytes.map(content => createHash('sha256').update(content).digest('hex'));
  const inputCalls = new Map<number, number>();
  const sourceUrls: string[] = [];
  let activeInputs = 0;
  let maxActiveInputs = 0;
  let archive = Buffer.alloc(0);
  globalThis.fetch = (async (request, init) => {
    const url = String(request);
    if (url.endsWith('/archive/claim')) return Response.json({ lease: 'lease', count, totalBytes: count });
    if (url.endsWith('/archive/input')) {
      const { index } = JSON.parse(String(init?.body)) as { index: number };
      const call = (inputCalls.get(index) ?? 0) + 1;
      inputCalls.set(index, call);
      activeInputs++;
      maxActiveInputs = Math.max(maxActiveInputs, activeInputs);
      await new Promise(resolve => setTimeout(resolve, 10));
      activeInputs--;
      const stale = index === 1 && call === 1;
      return Response.json({
        name: `file-${index}.txt`,
        url: stale ? `https://storage.test/input?index=${index}&X-Amz-Date=20000101T000000Z&X-Amz-Expires=300&X-Amz-Signature=stale`
          : `https://storage.test/input?index=${index}&X-Amz-Expires=300&X-Amz-Signature=fresh`,
        bytes: 1,
        digest: digests[index],
      });
    }
    if (url.startsWith('https://storage.test/input?')) {
      sourceUrls.push(url);
      const index = Number(new URL(url).searchParams.get('index'));
      return new Response(bytes[index]);
    }
    if (url.endsWith('/archive/sign')) return Response.json({ url: 'https://storage.test/output', headers: { 'if-none-match': '*' } });
    if (url.endsWith('/output')) {
      const chunks: Buffer[] = [];
      for await (const chunk of init?.body as unknown as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
      archive = Buffer.concat(chunks);
      return new Response(null, { status: 200 });
    }
    if (url.endsWith('/archive/complete')) return new Response(null, { status: 204 });
    throw new Error('Unexpected request');
  }) as typeof fetch;
  try {
    expect(await runArchive({ url: 'https://coordinator.test', token: 'secret', root, signal: new AbortController().signal })).toBe(true);
    expect(archive.length).toBeGreaterThan(count);
    expect(maxActiveInputs).toBeGreaterThan(1);
    expect(maxActiveInputs).toBeLessThanOrEqual(4);
    expect(inputCalls.get(1)).toBe(2);
    expect(sourceUrls.some(url => url.includes('index=1') && url.includes('X-Amz-Signature=fresh'))).toBe(true);
    expect(sourceUrls.some(url => url.includes('X-Amz-Signature=stale'))).toBe(false);
    expect(await readdir(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('admits scratch against the exact planned archive byte bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  const content = Buffer.from('hello');
  const digest = createHash('sha256').update(content).digest('hex');
  const planned = content.length + ARCHIVE_OVERHEAD_BYTES;
  let available = BigInt(planned - 1);
  const statfs = spyOn(filesystem, 'statfs').mockImplementation(async () => ({ bavail: available, bsize: 1n }) as never);
  let capacityRelease = false;
  let allowWork = false;
  globalThis.fetch = (async (request, init) => {
    const url = String(request);
    if (url.endsWith('/archive/claim')) return Response.json({ lease: 'lease', count: 1, totalBytes: content.length });
    if (url.endsWith('/archive/input')) {
      if (!allowWork) throw new Error('Must fail before requesting input');
      return Response.json({ name: 'hello.txt', url: 'https://storage.test/input', bytes: content.length, digest });
    }
    if (url.endsWith('/input')) return new Response(content);
    if (url.endsWith('/archive/sign')) return Response.json({ url: 'https://storage.test/output', headers: { 'if-none-match': '*' } });
    if (url.endsWith('/output')) {
      for await (const _chunk of init?.body as unknown as AsyncIterable<Buffer>) { /* drain */ }
      return new Response(null, { status: 200 });
    }
    if (url.endsWith('/archive/complete')) return new Response(null, { status: 204 });
    if (url.endsWith('/archive/release')) {
      capacityRelease = JSON.parse(String(init?.body)).capacity === true;
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected request');
  }) as typeof fetch;
  try {
    await expect(runArchive({ url: 'https://coordinator.test', token: 'secret', root, signal: new AbortController().signal }))
      .rejects.toThrow('Archive processing failed');
    expect(capacityRelease).toBe(true);
    available = BigInt(planned);
    allowWork = true;
    expect(await runArchive({ url: 'https://coordinator.test', token: 'secret', root, signal: new AbortController().signal })).toBe(true);
    expect(await readdir(root)).toEqual([]);
  } finally {
    statfs.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test('removes only stale private archive scratch directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  try {
    const stale = join(root, 'archive-old123');
    const publicDir = join(root, 'archive-pub123');
    const recent = join(root, 'archive-new123');
    await mkdir(stale, { mode: 0o700 });
    await mkdir(publicDir, { mode: 0o755 });
    await chmod(publicDir, 0o755);
    await mkdir(recent, { mode: 0o700 });
    const old = new Date(Date.now() - 7_200_000);
    await utimes(stale, old, old);
    await utimes(publicDir, old, old);
    await cleanupArchiveScratch(root);
    expect((await readdir(root)).sort()).toEqual(['archive-new123', 'archive-pub123']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
