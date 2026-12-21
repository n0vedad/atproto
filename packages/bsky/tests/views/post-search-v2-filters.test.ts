import { type PartialMessage, Timestamp } from '@bufbuild/protobuf'
import { describe, expect } from 'vitest'
import {
  type RecordRef,
  type TestNetwork,
  assetPath,
  usersSeed,
} from '@atproto/dev-env'
import type { SearchPostsV2Request } from '../../src/proto/bsky_pb.js'
import { networkTestWithSeed } from '../_fixtures.js'

// The dev env's own `searchPostsV2` (the data plane's routes/search.ts): each
// filter and exclusion of the request, over posts that all hold "okapi".

const DAY_MS = 24 * 60 * 60 * 1000

const it = networkTestWithSeed(async (sc) => {
  const { network } = sc
  await usersSeed(sc)
  const { alice, carol, dan } = sc.dids

  const link = await sc.post(
    dan,
    'okapi link',
    [
      {
        index: { byteStart: 0, byteEnd: 5 },
        features: [
          {
            $type: 'app.bsky.richtext.facet#link',
            uri: 'https://News.Example.com/okapi?x=1',
          },
        ],
      },
    ],
    undefined,
    undefined,
    { langs: ['en-US'] },
  )
  await sc.post(dan, 'okapi external', undefined, undefined, undefined, {
    langs: ['fr-CA'],
    embed: {
      $type: 'app.bsky.embed.external',
      external: {
        uri: 'https://example.org/page',
        title: 'page',
        description: '',
      },
    },
  })
  await sc.post(
    dan,
    'okapi @alice.test',
    [
      {
        index: { byteStart: 6, byteEnd: 17 },
        features: [{ $type: 'app.bsky.richtext.facet#mention', did: alice }],
      },
    ],
    undefined,
    undefined,
    { langs: ['ja'] },
  )
  await sc.post(dan, 'okapi #Zebra', [
    {
      index: { byteStart: 6, byteEnd: 12 },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'Zebra' }],
    },
  ])
  await sc.post(dan, 'okapi herd', undefined, undefined, undefined, {
    tags: ['zebra'],
  })
  await sc.post(dan, 'okapi #zebrafish', [
    {
      index: { byteStart: 6, byteEnd: 16 },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'zebrafish' }],
    },
  ])
  await sc.post(dan, 'okapi quote', undefined, undefined, link.ref)
  const image = await sc.uploadFile(
    dan,
    assetPath('key-landscape-small.jpg'),
    'image/jpeg',
  )
  await sc.post(dan, 'okapi photo', undefined, [image])
  const { data: video } = await sc.agent.com.atproto.repo.uploadBlob(
    Buffer.from('notarealvideo'),
    { headers: sc.getHeaders(dan), encoding: 'video/mp4' },
  )
  await sc.post(dan, 'okapi video', undefined, undefined, undefined, {
    embed: { $type: 'app.bsky.embed.video', video: video.blob },
  })
  await sc.post(dan, 'okapi old')
  await sc.post(carol, 'okapi by carol')
  await sc.follow(alice, carol)
  await network.processAll()

  const reply = await sc.reply(dan, link.ref, link.ref, 'okapi reply')
  await network.processAll()
  await sc.reply(carol, link.ref, reply.ref, 'okapi nested')
  await network.processAll()

  // Indexed two months ago: outside the window a search has without `allTime`.
  await network.bsky.db.db
    .updateTable('post')
    .set({ indexedAt: new Date(Date.now() - 60 * DAY_MS).toISOString() })
    .where('uri', '=', sc.posts[dan][9].ref.uriStr)
    .execute()
}).extend('posts', { scope: 'file' }, ({ sc }) => {
  const { carol, dan } = sc.dids
  const [
    link,
    external,
    mention,
    crossing,
    herd,
    zebrafish,
    quote,
    photo,
    video,
    old,
  ] = sc.posts[dan]
  const [byCarol] = sc.posts[carol]
  const [reply] = sc.replies[dan]
  const [nested] = sc.replies[carol]
  return {
    link,
    external,
    mention,
    crossing,
    herd,
    zebrafish,
    quote,
    photo,
    video,
    old,
    byCarol,
    reply,
    nested,
  }
})

type Posts = Record<string, { ref: RecordRef }>

describe('searchPostsV2 filters in the dev data plane', () => {
  const search = async (
    network: TestNetwork,
    req: PartialMessage<SearchPostsV2Request>,
  ): Promise<string[]> => {
    const res = await network.bsky.ctx.dataplane.searchPostsV2({
      allTime: true,
      ...req,
      params: { query: 'okapi', limit: 100, ...req.params },
    })
    return res.posts.map((p) => p.uri).sort()
  }
  const uris = (posts: Posts, ...names: string[]) =>
    names.map((name) => posts[name].ref.uriStr).sort()

  it('hashtags: any of them, from facets or the record, in any case', async ({
    network,
    posts,
  }) => {
    expect(
      await search(network, { filters: { hashtags: ['ZEBRA', 'unused'] } }),
    ).toStrictEqual(uris(posts, 'crossing', 'herd'))
    expect(
      await search(network, {
        params: { query: 'okapi #' },
        exclude: { hashtags: ['zebra', 'zebrafish'] },
      }),
    ).toStrictEqual([])
  })

  it('authors: handles, DIDs and `me`; none resolved matches nothing', async ({
    network,
    posts,
    sc,
  }) => {
    const { carol, dan } = sc.dids
    const byCarol = uris(posts, 'byCarol', 'nested')
    expect(
      await search(network, { filters: { authors: ['carol.test'] } }),
    ).toStrictEqual(byCarol)
    expect(
      await search(network, { filters: { authors: [carol] } }),
    ).toStrictEqual(byCarol)
    expect(
      await search(network, {
        params: { viewer: carol },
        filters: { authors: ['me'] },
      }),
    ).toStrictEqual(byCarol)
    expect(
      await search(network, {
        params: { query: 'okapi from:me', viewer: carol },
      }),
    ).toStrictEqual(byCarol)
    expect(
      await search(network, { filters: { authors: ['nobody.test'] } }),
    ).toStrictEqual([])
    expect(
      await search(network, { exclude: { authors: [dan] } }),
    ).toStrictEqual(byCarol)
  })

  it('mentions: by mention facet, also `mentions:` and `to:` in the query', async ({
    network,
    posts,
    sc,
  }) => {
    const { alice } = sc.dids
    const mention = uris(posts, 'mention')
    expect(
      await search(network, { filters: { mentions: ['alice.test'] } }),
    ).toStrictEqual(mention)
    expect(
      await search(network, {
        params: { query: 'okapi mentions:me', viewer: alice },
      }),
    ).toStrictEqual(mention)
    expect(
      await search(network, { params: { query: 'okapi to:@alice.test' } }),
    ).toStrictEqual(mention)
    expect(
      await search(network, { params: { query: `okapi mentions:${alice}` } }),
    ).toStrictEqual(mention)
    expect(
      await search(network, { exclude: { mentions: [alice] } }),
    ).not.toContain(mention[0])
  })

  it('domains and urls: link facets and external embeds', async ({
    network,
    posts,
  }) => {
    expect(
      await search(network, { filters: { domains: ['example.com'] } }),
    ).toStrictEqual(uris(posts, 'link'))
    expect(
      await search(network, {
        filters: { domains: ['news.example.com', 'example.org'] },
      }),
    ).toStrictEqual(uris(posts, 'link', 'external'))
    expect(
      await search(network, { filters: { domains: ['ample.com'] } }),
    ).toStrictEqual([])
    expect(
      await search(network, { exclude: { domains: ['example.com'] } }),
    ).not.toContain(uris(posts, 'link')[0])
    expect(
      await search(network, {
        filters: { urls: ['https://example.org/page'] },
      }),
    ).toStrictEqual(uris(posts, 'external'))
    expect(
      await search(network, {
        params: { query: 'okapi e' },
        exclude: { urls: ['https://example.org/page'] },
      }),
    ).toStrictEqual([])
  })

  it('embeddedAtUris: the posts that embed the record', async ({
    network,
    posts,
  }) => {
    const link = posts.link.ref.uriStr
    expect(
      await search(network, { filters: { embeddedAtUris: [link] } }),
    ).toStrictEqual(uris(posts, 'quote'))
    expect(
      await search(network, {
        params: { query: 'okapi quote' },
        exclude: { embeddedAtUris: [link] },
      }),
    ).toStrictEqual([])
  })

  it('languages: by the two-letter prefix', async ({ network, posts }) => {
    expect(
      await search(network, { filters: { languages: ['en'] } }),
    ).toStrictEqual(uris(posts, 'link'))
    expect(
      await search(network, { filters: { languages: ['fr', 'ja'] } }),
    ).toStrictEqual(uris(posts, 'external', 'mention'))
    expect(
      await search(network, {
        params: { query: 'okapi ex' },
        exclude: { languages: ['fr'] },
      }),
    ).toStrictEqual([])
  })

  it('hasMedia and hasVideo', async ({ network, posts }) => {
    expect(await search(network, { hasMedia: true })).toStrictEqual(
      uris(posts, 'photo', 'video'),
    )
    expect(await search(network, { hasVideo: true })).toStrictEqual(
      uris(posts, 'video'),
    )
  })

  it('replies: parent, thread root, only replies, no replies', async ({
    network,
    posts,
  }) => {
    const link = posts.link.ref.uriStr
    expect(await search(network, { replyParentUri: link })).toStrictEqual(
      uris(posts, 'reply'),
    )
    expect(await search(network, { threadRootUri: link })).toStrictEqual(
      uris(posts, 'link', 'reply', 'nested'),
    )
    expect(await search(network, { repliesOnly: true })).toStrictEqual(
      uris(posts, 'reply', 'nested'),
    )
    const withoutReplies = await search(network, { excludeReplies: true })
    expect(withoutReplies).toContain(link)
    expect(withoutReplies).not.toContain(posts.reply.ref.uriStr)
    expect(withoutReplies).not.toContain(posts.nested.ref.uriStr)
  })

  it('following: the accounts the viewer follows; nothing without a viewer', async ({
    network,
    posts,
    sc,
  }) => {
    expect(
      await search(network, {
        params: { viewer: sc.dids.alice },
        following: true,
      }),
    ).toStrictEqual(uris(posts, 'byCarol', 'nested'))
    expect(await search(network, { following: true })).toStrictEqual([])
  })

  it('since, until and the recent window without allTime', async ({
    network,
    posts,
  }) => {
    const old = posts.old.ref.uriStr
    expect(await search(network, {})).toContain(old)
    expect(await search(network, { allTime: false })).not.toContain(old)
    expect(
      await search(network, {
        allTime: false,
        since: Timestamp.fromDate(new Date(Date.now() - 90 * DAY_MS)),
      }),
    ).not.toContain(old)
    expect(
      await search(network, {
        until: Timestamp.fromDate(new Date(Date.now() - 30 * DAY_MS)),
      }),
    ).toStrictEqual([old])
    expect(
      await search(network, {
        since: Timestamp.fromDate(new Date(Date.now() - 30 * DAY_MS)),
      }),
    ).not.toContain(old)
  })
})
