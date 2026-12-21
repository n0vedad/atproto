import type { ServiceImpl } from '@connectrpc/connect'
import { sql } from 'kysely'
import type { Service } from '../../../proto/bsky_connect.js'
import type { SearchPostsV2Request } from '../../../proto/bsky_pb.js'
import type { Database } from '../db/index.js'
import {
  IndexedAtDidKeyset,
  TimeCidKeyset,
  paginate,
} from '../db/pagination.js'
import { parsePostSearchQuery } from '../util.js'

export default (db: Database): Partial<ServiceImpl<typeof Service>> => {
  const searchActorsImpl = async (req: {
    term: string
    limit: number
    cursor?: string
  }) => {
    const { term, limit, cursor } = req
    const { ref } = db.db.dynamic
    let builder = db.db
      .selectFrom('actor')
      .where('actor.handle', 'like', `%${cleanQuery(term)}%`)
      .selectAll()

    const keyset = new IndexedAtDidKeyset(
      ref('actor.indexedAt'),
      ref('actor.did'),
    )
    builder = paginate(builder, {
      limit,
      cursor,
      keyset,
      tryIndex: true,
    })

    const page = keyset.page(await builder.execute(), limit)

    return {
      dids: page.items.map((row) => row.did),
      cursor: page.cursor,
    }
  }

  const searchPostsImpl = async (req: {
    term: string
    limit: number
    cursor?: string
  }) => {
    const { term, limit, cursor } = req
    const { q, author } = parsePostSearchQuery(term)

    let authorDid = author
    if (author && !author?.startsWith('did:')) {
      const res = await db.db
        .selectFrom('actor')
        .where('handle', '=', author)
        .selectAll()
        .executeTakeFirst()
      authorDid = res?.did
    }

    const { ref } = db.db.dynamic
    let builder = db.db
      .selectFrom('post')
      .where('post.text', 'like', `%${q}%`)
      .selectAll()

    if (authorDid) {
      builder = builder.where('post.creator', '=', authorDid)
    }

    const keyset = new TimeCidKeyset(ref('post.sortAt'), ref('post.cid'))
    builder = paginate(builder, {
      limit,
      cursor,
      keyset,
      tryIndex: true,
    })

    const page = keyset.page(await builder.execute(), limit)
    return {
      uris: page.items.map((row) => row.uri),
      cursor: page.cursor,
    }
  }

  /**
   * The DIDs of the given accounts: DIDs as they are, handles resolved, `me`
   * the viewer. Accounts that resolve to nothing are left out.
   */
  const resolveActors = async (
    actors: string[],
    viewer: string | undefined,
  ): Promise<string[]> => {
    const dids = new Set<string>()
    const handles: string[] = []
    for (const actor of actors) {
      if (actor === 'me') {
        if (viewer) dids.add(viewer)
      } else if (actor.startsWith('did:')) {
        dids.add(actor)
      } else {
        handles.push(actor.toLowerCase())
      }
    }
    if (handles.length) {
      const rows = await db.db
        .selectFrom('actor')
        .where('handle', 'in', handles)
        .select('did')
        .execute()
      for (const row of rows) dids.add(row.did)
    }
    return [...dids]
  }

  /** The rich-text facet features of the post's record, one row each. */
  const facetFeatures = sql`
    record,
    jsonb_array_elements(coalesce(record.json::jsonb -> 'facets', '[]'::jsonb)) facet,
    jsonb_array_elements(coalesce(facet -> 'features', '[]'::jsonb)) feature
  `

  /** The URIs the post links to: its link facets and its external embed. */
  const linkedUris = sql`(
    select feature ->> 'uri' as uri
    from ${facetFeatures}
    where record.uri = post.uri
      and feature ->> '$type' = 'app.bsky.richtext.facet#link'
    union all
    select post_embed_external.uri
    from post_embed_external
    where post_embed_external."postUri" = post.uri
  )`

  /** Whether the post has any of `tags`, case-insensitively: as a tag facet, or in the record's `tags`. */
  const hasAnyTag = (tags: string[]) => {
    const lowered = tags.map((tag) => tag.toLowerCase())
    return sql<boolean>`(
      exists (
        select 1
        from ${facetFeatures}
        where record.uri = post.uri
          and lower(feature ->> 'tag') in (${sql.join(lowered)})
      )
      or exists (
        select 1
        from jsonb_array_elements_text(coalesce(post.tags, '[]'::jsonb)) "recordTag"
        where lower("recordTag") in (${sql.join(lowered)})
      )
    )`
  }

  /** Whether the post mentions any of `dids` with a mention facet. */
  const mentionsAny = (dids: string[]) => sql<boolean>`exists (
    select 1
    from ${facetFeatures}
    where record.uri = post.uri
      and feature ->> '$type' = 'app.bsky.richtext.facet#mention'
      and feature ->> 'did' in (${sql.join(dids)})
  )`

  /**
   * Whether the post links to any of `domains`: a link whose host is the
   * domain or one of its subdomains, case-insensitively.
   */
  const linksToAnyDomain = (domains: string[]) => {
    const matches = domains.map((domain) => {
      const lowered = domain.toLowerCase()
      return sql<boolean>`(link.host = ${lowered} or link.host like ${`%.${lowered}`})`
    })
    return sql<boolean>`exists (
      select 1
      from (
        select lower(substring(linked.uri from '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^@/?#]*@)?([^/:?#]+)')) as host
        from ${linkedUris} linked
      ) link
      where ${sql.join(matches, sql` or `)}
    )`
  }

  /** Whether the post links to any of `urls`. */
  const linksToAnyUrl = (urls: string[]) => sql<boolean>`exists (
    select 1 from ${linkedUris} linked where linked.uri in (${sql.join(urls)})
  )`

  /** Whether the post embeds any of the records at `uris`, also beside media. */
  const embedsAny = (uris: string[]) => sql<boolean>`exists (
    select 1
    from post_embed_record
    where post_embed_record."postUri" = post.uri
      and post_embed_record."embedUri" in (${sql.join(uris)})
  )`

  /**
   * Whether the post is in any of `languages`, by the two-letter prefix of
   * the codes on either side (`PostsFilters.languages`).
   */
  const inAnyLanguage = (languages: string[]) => {
    const prefixes = languages.map((lang) => lang.slice(0, 2).toLowerCase())
    return sql<boolean>`exists (
      select 1
      from jsonb_array_elements_text(coalesce(post.langs, '[]'::jsonb)) lang
      where lower(left(lang, 2)) in (${sql.join(prefixes)})
    )`
  }

  const hasImages = sql<boolean>`(
    exists (select 1 from post_embed_image where post_embed_image."postUri" = post.uri)
    or exists (select 1 from post_embed_gallery_image where post_embed_gallery_image."postUri" = post.uri)
  )`
  const hasVideo = sql<boolean>`exists (
    select 1 from post_embed_video where post_embed_video."postUri" = post.uri
  )`

  /** How far back a search goes without `allTime` (`SearchPostsV2Request.all_time`). */
  const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

  /**
   * `searchPostsV2` over the dev database: the query's text as
   * `searchPosts` matches it, then every filter and exclusion of the
   * request. The order is always by recency: the dev env has no ranking for
   * `top`, and no analyzers for `queryLanguage`.
   */
  const searchPostsV2Impl = async (req: SearchPostsV2Request) => {
    const viewer = req.params?.viewer || undefined
    const limit = req.params?.limit || 25
    const cursor = req.params?.cursor || undefined
    const filters = req.filters
    const exclude = req.exclude

    // `from:`, `mentions:` and `to:` left in the query, `me` among them.
    const queryAuthors: string[] = []
    const queryMentions: string[] = []
    const words: string[] = []
    const { q, author } = parsePostSearchQuery(req.params?.query ?? '')
    if (author) queryAuthors.push(author)
    for (const word of q.split(' ')) {
      // All of what follows the operator: a DID holds colons itself.
      const [, mentioned] = /^(?:mentions|to):@?(.+)$/.exec(word) ?? []
      if (mentioned) {
        queryMentions.push(mentioned)
      } else if (word) {
        words.push(word)
      }
    }

    const { ref } = db.db.dynamic
    let builder = db.db
      .selectFrom('post')
      .where('post.text', 'like', `%${words.join(' ')}%`)
      .selectAll()

    // Each list keeps the posts that match any of its values; a list whose
    // values all fail to resolve matches nothing.
    for (const list of [queryAuthors, filters?.authors ?? []]) {
      if (!list.length) continue
      const dids = await resolveActors(list, viewer)
      if (!dids.length) return { uris: [], cursor: undefined }
      builder = builder.where('post.creator', 'in', dids)
    }
    for (const list of [queryMentions, filters?.mentions ?? []]) {
      if (!list.length) continue
      const dids = await resolveActors(list, viewer)
      if (!dids.length) return { uris: [], cursor: undefined }
      builder = builder.where(mentionsAny(dids))
    }
    if (filters?.domains.length) {
      builder = builder.where(linksToAnyDomain(filters.domains))
    }
    if (filters?.urls.length) {
      builder = builder.where(linksToAnyUrl(filters.urls))
    }
    if (filters?.embeddedAtUris.length) {
      builder = builder.where(embedsAny(filters.embeddedAtUris))
    }
    if (filters?.hashtags.length) {
      builder = builder.where(hasAnyTag(filters.hashtags))
    }
    if (filters?.languages.length) {
      builder = builder.where(inAnyLanguage(filters.languages))
    }

    // Exclusions drop the posts that match any of their values.
    if (exclude?.authors.length) {
      const dids = await resolveActors(exclude.authors, viewer)
      if (dids.length) builder = builder.where('post.creator', 'not in', dids)
    }
    if (exclude?.mentions.length) {
      const dids = await resolveActors(exclude.mentions, viewer)
      if (dids.length)
        builder = builder.where(sql<boolean>`not ${mentionsAny(dids)}`)
    }
    if (exclude?.domains.length) {
      builder = builder.where(
        sql<boolean>`not ${linksToAnyDomain(exclude.domains)}`,
      )
    }
    if (exclude?.urls.length) {
      builder = builder.where(sql<boolean>`not ${linksToAnyUrl(exclude.urls)}`)
    }
    if (exclude?.embeddedAtUris.length) {
      builder = builder.where(
        sql<boolean>`not ${embedsAny(exclude.embeddedAtUris)}`,
      )
    }
    if (exclude?.hashtags.length) {
      builder = builder.where(sql<boolean>`not ${hasAnyTag(exclude.hashtags)}`)
    }
    if (exclude?.languages.length) {
      builder = builder.where(
        sql<boolean>`not ${inAnyLanguage(exclude.languages)}`,
      )
    }

    // Without `allTime`, `since` and `until` are capped to the recent window.
    let since = req.since?.toDate()
    if (!req.allTime) {
      const windowStart = new Date(Date.now() - RECENT_WINDOW_MS)
      if (!since || since < windowStart) since = windowStart
    }
    if (since) {
      builder = builder.where('post.indexedAt', '>=', since.toISOString())
    }
    const until = req.until?.toDate()
    if (until) {
      builder = builder.where('post.indexedAt', '<', until.toISOString())
    }

    if (req.hasMedia) {
      builder = builder.where(sql<boolean>`(${hasImages} or ${hasVideo})`)
    }
    if (req.hasVideo) {
      builder = builder.where(hasVideo)
    }

    if (req.replyParentUri) {
      builder = builder.where('post.replyParent', '=', req.replyParentUri)
    }
    if (req.threadRootUri) {
      const root = req.threadRootUri
      builder = builder.where((eb) =>
        eb.or([eb('post.uri', '=', root), eb('post.replyRoot', '=', root)]),
      )
    }
    if (req.excludeReplies) {
      builder = builder.where('post.replyParent', 'is', null)
    }
    if (req.repliesOnly) {
      builder = builder.where('post.replyParent', 'is not', null)
    }

    if (req.following) {
      if (!viewer) return { uris: [], cursor: undefined }
      builder = builder.where('post.creator', 'in', (eb) =>
        eb
          .selectFrom('follow')
          .where('follow.creator', '=', viewer)
          .select('follow.subjectDid'),
      )
    }

    const keyset = new TimeCidKeyset(ref('post.sortAt'), ref('post.cid'))
    builder = paginate(builder, {
      limit,
      cursor,
      keyset,
      tryIndex: true,
    })

    const page = keyset.page(await builder.execute(), limit)
    return {
      uris: page.items.map((row) => row.uri),
      cursor: page.cursor,
    }
  }

  const searchStarterPacksImpl = async (req: {
    term: string
    limit: number
    cursor?: string
  }) => {
    const { term, limit, cursor } = req
    const { ref } = db.db.dynamic
    let builder = db.db
      .selectFrom('starter_pack')
      .where('starter_pack.name', 'ilike', `%${term}%`)
      .selectAll()

    const keyset = new TimeCidKeyset(
      ref('starter_pack.sortAt'),
      ref('starter_pack.cid'),
    )

    builder = paginate(builder, {
      limit,
      cursor,
      keyset,
      tryIndex: true,
    })

    const page = keyset.page(await builder.execute(), limit)

    return {
      uris: page.items.map((row) => row.uri),
      cursor: page.cursor,
    }
  }

  return {
    // @TODO actor search endpoints still fall back to search service
    searchActors: searchActorsImpl,

    // @TODO post search endpoint still falls back to search service
    searchPosts: searchPostsImpl,

    searchStarterPacks: searchStarterPacksImpl,

    // V2 endpoints reuse the V1 SQL for dev env and reshape the response.
    async searchActorsV2(req) {
      const { dids, cursor } = await searchActorsImpl({
        term: req.params?.query ?? '',
        limit: req.params?.limit ?? 25,
        cursor: req.params?.cursor,
      })
      return {
        actors: dids.map((did) => ({ did, score: 0 })),
        pageInfo: { cursor: cursor ?? '', hitsTotal: 0n },
      }
    },

    async searchActorsTypeahead(req) {
      const { dids } = await searchActorsImpl({
        term: req.params?.query ?? '',
        limit: req.params?.limit || 10,
      })
      return {
        actors: dids.map((did) => ({ did, score: 0 })),
      }
    },

    async searchPostsV2(req) {
      const { uris, cursor } = await searchPostsV2Impl(req)
      return {
        posts: uris.map((uri) => ({ uri, score: 0 })),
        pageInfo: { cursor: cursor ?? '', hitsTotal: 0n },
        detectedQueryLanguages: [],
      }
    },

    async searchStarterPacksV2(req) {
      const { uris, cursor } = await searchStarterPacksImpl({
        term: req.params?.query ?? '',
        limit: req.params?.limit ?? 25,
        cursor: req.params?.cursor,
      })
      return {
        starterPacks: uris.map((uri) => ({ uri, score: 0 })),
        pageInfo: { cursor: cursor ?? '', hitsTotal: 0n },
      }
    },
  }
}

// Remove leading @ in case a handle is input that way
const cleanQuery = (query: string) => query.trim().replace(/^@/g, '')
