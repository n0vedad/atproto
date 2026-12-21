import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, test, vi } from 'vitest'
import { streamToNodeBuffer } from '@atproto/common'
import { BlobNotFoundError } from '@atproto/repo'
import type { AppContext } from '../context.js'
import { BlobDiskCache, createMiddleware } from './server.js'

const it = test
  // A cache in a temp dir of its own
  .extend('dir', async ({}, { onCleanup }) => {
    const dir = await mkdtemp(join(tmpdir(), 'bsky-blob-cache-'))
    onCleanup(() => rm(dir, { recursive: true, force: true }))
    return dir
  })
  .extend('cache', ({ dir }) => new BlobDiskCache(dir))

const notFound = (err: unknown) => err instanceof BlobNotFoundError

// Resolves once the only file in the cache dir holds `size` bytes
async function written(dir: string, size: number) {
  await vi.waitFor(async () => {
    const [name, ...rest] = await readdir(dir)
    expect(rest).toEqual([])
    expect((await stat(join(dir, name))).size).toBe(size)
  })
}

describe(BlobDiskCache, () => {
  it('serves an entry only once it is completely written', async ({
    dir,
    cache,
  }) => {
    const stream = new PassThrough()
    const put = cache.put('key', stream)

    stream.write('abc')
    await written(dir, 3)
    await expect(cache.get('key')).rejects.toSatisfy(notFound)

    stream.end('def')
    await put
    const entry = await cache.get('key')
    expect(entry.size).toBe(6)
    expect((await streamToNodeBuffer(entry)).toString()).toBe('abcdef')
  })

  it('discards an entry whose stream fails', async ({ dir, cache }) => {
    const stream = new PassThrough()
    const put = cache.put('key', stream)

    stream.write('abc')
    await written(dir, 3)
    stream.destroy(new Error('upstream failed'))

    await expect(put).rejects.toThrow('upstream failed')
    await expect(cache.get('key')).rejects.toSatisfy(notFound)
    expect(await readdir(dir)).toEqual([])
  })
})

describe(createMiddleware, () => {
  it('lets go of a cached image whose response closed before it was sent', async ({
    dir,
    cache,
  }) => {
    const did = 'did:plc:abc'
    const cid = 'bafkreidgu3x4rdl3lkhwadurhpwkitl3njwc4n6zfrb7ozvf7gzkv3m6am'
    const stream = new PassThrough()
    const put = cache.put([did, cid, 'avatar'].join('::'), stream)
    stream.end('image')
    await put

    const served: NodeJS.ReadableStream[] = []
    const get = BlobDiskCache.prototype.get
    const spy = vi
      .spyOn(BlobDiskCache.prototype, 'get')
      .mockImplementation(async function (this: BlobDiskCache, key) {
        const entry = await get.call(this, key)
        served.push(entry)
        return entry
      })
    try {
      const ctx = { cfg: { blobCacheLocation: dir } } as unknown as AppContext
      const middleware = createMiddleware(ctx, { prefix: '/img/' })
      // A response the client closes while the cache is read: the pipeline
      // to it cannot start (ERR_STREAM_UNABLE_TO_PIPE).
      const res = Object.assign(new Writable({ write: (_c, _e, cb) => cb() }), {
        statusCode: 0,
        headersSent: false,
        setHeader: () => {},
        removeHeader: () => {},
      })
      const req = { method: 'GET', url: `/img/avatar/plain/${did}/${cid}@jpeg` }
      const next = vi.fn()
      const handled = middleware(req as never, res as never, next)
      res.destroy()
      await handled

      expect(served).toHaveLength(1)
      // Destroyed, its file handle is closed rather than left to the garbage
      // collector, which ends the process from Node 25 on.
      expect((served[0] as PassThrough).destroyed).toBe(true)
      expect(next).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
