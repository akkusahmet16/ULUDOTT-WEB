import "server-only";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { getSozlukDatabase } from "../../../lib/database/client.ts";
import {
  withSozlukTransaction,
  type DbTx,
} from "../../../lib/database/transaction.ts";
import {
  normalizeSozlukNick,
  normalizeSozlukTitle,
  toSozlukSlug,
} from "../domain/slug.ts";
import {
  createEntrySchema,
  createTopicSchema,
  reportEntrySchema,
  updateEntrySchema,
  voteEntrySchema,
  type CreateEntryInput,
  type CreateTopicInput,
  type ReportEntryInput,
} from "../domain/validation.ts";
import {
  createTopic,
  ensureDefaultChannels,
  findAuthorByNick,
  findChannelBySlug,
  findEntryById,
  findTopicById,
  findTopicByNormalizedTitle,
  findTopicBySlug,
  getViewerEntryStates,
  insertEntry,
  insertEntryReport,
  listActiveChannels,
  listAuthorEntriesAndStats,
  listLeftFrameTopics,
  listPopularStreamEntries,
  listRandomTopicSlugPool,
  listTopicEntries,
  MAX_SEARCH_QUERY_LENGTH,
  searchTopicsByQuery,
  softDeleteEntryRecord,
  toggleEntryFavorite,
  updateEntryContent,
  upsertEntryVote,
} from "../infrastructure/sozluk-repository.ts";
import type { SozlukSessionAuthor } from "./sozluk-auth-service.ts";

const PAGE_SIZE = 10;
const MAX_TOPIC_PAGE = 500;
const uuidSchema = z.uuid();

function assertAuthorActive(author: SozlukSessionAuthor) {
  if (author.status === "banned") throw new Error("SOZLUK_ACCOUNT_BANNED");
  if (author.status !== "active") throw new Error("SOZLUK_AUTHOR_MUTED");
}

function assertEntryUuid(entryId: string): string {
  const parsed = uuidSchema.safeParse(entryId);
  if (!parsed.success) throw new Error("SOZLUK_INVALID_ID");
  return parsed.data;
}

let cachedChannels: Awaited<ReturnType<typeof listActiveChannels>> | null = null;
let defaultChannelsEnsured = false;

async function getCachedChannels() {
  if (cachedChannels) return cachedChannels;
  const db = getSozlukDatabase();
  if (!defaultChannelsEnsured) {
    await ensureDefaultChannels(db);
    defaultChannelsEnsured = true;
  }
  cachedChannels = await listActiveChannels(db);
  return cachedChannels;
}

const SIDEBAR_CACHE_TTL_MS = 15_000;
interface SidebarCacheEntry {
  data: Awaited<ReturnType<typeof listLeftFrameTopics>>;
  cachedAt: number;
}
const sidebarTopicsCache = new Map<string, SidebarCacheEntry>();

/*
 * Supabase (sözlük DB) VDS'den uzak bir bölgede; her round-trip ~300ms+.
 * Bu yüzden herkese açık okuma verisi süreç içi bellekte önbelleğe alınır ve
 * herhangi bir yazma işleminde (entry/başlık/oy/favori/silme) sürüm artırılarak
 * tamamı geçersiz kılınır. Tek Node süreci çalıştığı için tutarlıdır.
 */
const READ_CACHE_TTL_MS = 60_000;
const READ_CACHE_MAX = 500;
const SEARCH_CACHE_TTL_MS = 30_000;
const SEARCH_CACHE_MAX = 100;
const VIEWER_CACHE_TTL_MS = 30_000;
const VIEWER_CACHE_MAX = 200;

let dataVersion = 0;

interface CacheEntry {
  version: number;
  at: number;
  value: Promise<unknown>;
}

function createBoundedLruCache(maxEntries: number, ttlMs: number) {
  const map = new Map<string, CacheEntry>();

  function getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = map.get(key);
    if (hit) {
      if (hit.version === dataVersion && now - hit.at < ttlMs) {
        map.delete(key);
        map.set(key, hit);
        return hit.value as Promise<T>;
      }
      map.delete(key);
    }

    if (map.size >= maxEntries) {
      for (const [k, entry] of map) {
        if (entry.version !== dataVersion || now - entry.at >= ttlMs) {
          map.delete(k);
        }
      }
    }
    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }

    const version = dataVersion;
    const value = loader().catch((error: unknown) => {
      map.delete(key);
      throw error;
    });
    map.set(key, { version, at: now, value });
    return value;
  }

  return {
    getOrLoad,
    clear: () => map.clear(),
  };
}

const readCache = createBoundedLruCache(READ_CACHE_MAX, READ_CACHE_TTL_MS);
const searchCache = createBoundedLruCache(SEARCH_CACHE_MAX, SEARCH_CACHE_TTL_MS);
const viewerStateCache = createBoundedLruCache(VIEWER_CACHE_MAX, VIEWER_CACHE_TTL_MS);

function cachedRead<T>(key: string, loader: () => Promise<T>): Promise<T> {
  return readCache.getOrLoad(key, loader);
}

export function invalidateSidebarCache() {
  sidebarTopicsCache.clear();
  dataVersion += 1;
  readCache.clear();
  searchCache.clear();
  viewerStateCache.clear();
}

/** Yazma işlemi: commit sonrası tüm okuma önbelleğini geçersiz kılar. */
async function withTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
  const result = await withSozlukTransaction(fn);
  invalidateSidebarCache();
  return result;
}

const EMPTY_VIEWER_STATE = () => ({
  votes: new Map<string, 1 | -1>(),
  favorites: new Set<string>(),
});

function loadViewerState(viewerAuthorId: string | undefined, entryIds: string[]) {
  if (!viewerAuthorId || entryIds.length === 0) {
    return Promise.resolve(EMPTY_VIEWER_STATE());
  }
  return viewerStateCache.getOrLoad(
    `viewer:${viewerAuthorId}:${entryIds.join(",")}`,
    () => getViewerEntryStates(getSozlukDatabase(), viewerAuthorId, entryIds),
  );
}

async function getCachedSidebarTopics(opts: {
  mode: "gundem" | "bugun" | "kanal";
  channelSlug?: string;
}) {
  const cacheKey = `${opts.mode}:${opts.channelSlug ?? ""}`;
  const now = Date.now();
  const cached = sidebarTopicsCache.get(cacheKey);
  if (cached && now - cached.cachedAt < SIDEBAR_CACHE_TTL_MS) {
    return cached.data;
  }
  const db = getSozlukDatabase();
  const data = await listLeftFrameTopics(db, {
    mode: opts.mode,
    channelSlug: opts.channelSlug,
    limit: 35,
  });
  sidebarTopicsCache.set(cacheKey, { data, cachedAt: now });
  return data;
}

export async function getSozlukSidebarData(opts: {
  mode: "gundem" | "bugun" | "kanal";
  channelSlug?: string;
}) {
  const [channels, topics] = await Promise.all([
    getCachedChannels(),
    getCachedSidebarTopics(opts),
  ]);
  return { channels, topics };
}

export async function getSozlukHomeFeed(viewerAuthorId?: string) {
  const stream = await cachedRead("home-feed", () =>
    listPopularStreamEntries(getSozlukDatabase(), 12),
  );
  const entryIds = stream.map((item) => item.entry.id);
  const viewerState = await loadViewerState(viewerAuthorId, entryIds);

  return stream.map((item) => ({
    ...item,
    viewerVote: (viewerState.votes.get(item.entry.id) ?? 0) as -1 | 0 | 1,
    viewerFavorited: viewerState.favorites.has(item.entry.id),
  }));
}

function findTopicCached(slug: string) {
  return cachedRead(`topic:${slug}`, () =>
    findTopicBySlug(getSozlukDatabase(), slug),
  );
}

export async function getSozlukTopicTitle(slug: string) {
  const found = await findTopicCached(slug);
  return found?.topic ?? null;
}

export async function getSozlukChannelTopics(channelSlug: string) {
  return cachedRead(`channel-topics:${channelSlug}`, () =>
    listLeftFrameTopics(getSozlukDatabase(), {
      mode: "kanal",
      channelSlug,
      limit: 50,
    }),
  );
}

export async function getSozlukTopicPage(
  slug: string,
  opts: {
    filter: "all" | "sukela" | "today";
    page: number;
    viewerAuthorId?: string;
  },
) {
  const found = await findTopicCached(slug);
  if (!found) return null;

  const activeTopic = found.topic;
  const activeChannel = found.channel;

  const page = Math.min(
    Math.max(1, Number.isFinite(opts.page) ? Math.trunc(opts.page) : 1),
    MAX_TOPIC_PAGE,
  );
  const { total, rows } = await cachedRead(
    `topic-entries:${activeTopic.id}:${opts.filter}:${page}`,
    () =>
      listTopicEntries(getSozlukDatabase(), {
        topicId: activeTopic.id,
        filter: opts.filter,
        page,
        pageSize: PAGE_SIZE,
      }),
  );

  const entryIds = rows.map((r) => r.entry.id);
  const viewerState = await loadViewerState(opts.viewerAuthorId, entryIds);

  return {
    topic: activeTopic,
    channel: activeChannel,
    totalEntries: total,
    page,
    totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    entries: rows.map((r) => ({
      ...r,
      viewerVote: (viewerState.votes.get(r.entry.id) ?? 0) as -1 | 0 | 1,
      viewerFavorited: viewerState.favorites.has(r.entry.id),
    })),
  };
}

export async function getSozlukAuthorPage(
  nick: string,
  viewerAuthorId?: string,
) {
  if (!nick || nick.length > 64) return null;
  const normalized = normalizeSozlukNick(nick);
  if (!normalized) return null;
  const loaded = await cachedRead(`author:${normalized}`, async () => {
    const db = getSozlukDatabase();
    const found = await findAuthorByNick(db, normalized);
    if (!found) return null;
    return { author: found, stats: await listAuthorEntriesAndStats(db, found.id) };
  });
  if (!loaded) return null;
  const { author, stats: statsAndEntries } = loaded;
  const entryIds = statsAndEntries.entries.map((e) => e.entry.id);
  const viewerState = await loadViewerState(viewerAuthorId, entryIds);

  return {
    author: {
      id: author.id,
      nick: author.nick,
      rank: author.rank,
      bio: author.bio,
      createdAt: author.createdAt,
    },
    entryCount: statsAndEntries.entryCount,
    totalUpvotes: statsAndEntries.totalUpvotes,
    entries: statsAndEntries.entries.map((item) => ({
      ...item,
      viewerVote: (viewerState.votes.get(item.entry.id) ?? 0) as -1 | 0 | 1,
      viewerFavorited: viewerState.favorites.has(item.entry.id),
    })),
  };
}

export async function createSozlukTopicWithEntry(
  author: SozlukSessionAuthor,
  raw: CreateTopicInput,
) {
  assertAuthorActive(author);
  const input = createTopicSchema.parse(raw);
  const title = input.title.trim().replace(/\s+/g, " ");
  const normalizedTitle = normalizeSozlukTitle(title);
  const baseSlug = toSozlukSlug(title);
  if (!baseSlug) throw new Error("SOZLUK_INVALID_TITLE");

  return withTransaction(async (tx) => {
    await ensureDefaultChannels(tx);
    let topic = await findTopicByNormalizedTitle(tx, normalizedTitle);
    if (!topic) {
      let candidateSlug = baseSlug;
      const slugTaken = await findTopicBySlug(tx, candidateSlug);
      if (slugTaken) {
        candidateSlug = `${baseSlug}-${Date.now().toString(36).slice(-4)}`;
      }
      const channel = input.channelSlug
        ? await findChannelBySlug(tx, input.channelSlug)
        : await findChannelBySlug(tx, "gundem");

      topic = await createTopic(tx, {
        slug: candidateSlug,
        title,
        normalizedTitle,
        channelId: channel?.id ?? null,
        createdByAuthorId: author.id,
      });
    } else if (topic.isLocked) {
      throw new Error("SOZLUK_TOPIC_LOCKED");
    }

    const entry = await insertEntry(tx, {
      topicId: topic.id,
      authorId: author.id,
      content: input.content.trim(),
      status: author.rank === "caylak" ? "pending" : "published",
    });

    return { topic, entry };
  });
}

export async function createSozlukEntry(
  author: SozlukSessionAuthor,
  raw: CreateEntryInput,
) {
  assertAuthorActive(author);
  const input = createEntrySchema.parse(raw);

  return withTransaction(async (tx) => {
    const found = await findTopicBySlug(tx, input.topicSlug);
    if (!found) throw new Error("SOZLUK_TOPIC_NOT_FOUND");
    if (found.topic.isLocked) throw new Error("SOZLUK_TOPIC_LOCKED");

    const entry = await insertEntry(tx, {
      topicId: found.topic.id,
      authorId: author.id,
      content: input.content.trim(),
      status: author.rank === "caylak" ? "pending" : "published",
    });

    return { topic: found.topic, entry };
  });
}

export async function updateSozlukEntry(
  author: SozlukSessionAuthor,
  entryId: string,
  rawContent: string,
) {
  assertAuthorActive(author);
  const validId = assertEntryUuid(entryId);
  const input = updateEntrySchema.parse({ content: rawContent });
  return withTransaction(async (tx) => {
    const existing = await findEntryById(tx, validId);
    if (!existing || existing.status === "deleted") {
      throw new Error("SOZLUK_ENTRY_NOT_FOUND");
    }
    const isMod = author.rank === "moderator" || author.rank === "admin";
    if (existing.authorId !== author.id && !isMod) {
      throw new Error("SOZLUK_FORBIDDEN");
    }
    const topic = await findTopicById(tx, existing.topicId);
    if (topic?.isLocked) {
      throw new Error("SOZLUK_TOPIC_LOCKED");
    }
    return updateEntryContent(tx, validId, input.content.trim());
  });
}

export async function deleteSozlukEntry(
  author: SozlukSessionAuthor,
  entryId: string,
) {
  const validId = assertEntryUuid(entryId);
  return withTransaction(async (tx) => {
    const existing = await findEntryById(tx, validId);
    if (!existing || existing.status === "deleted") {
      throw new Error("SOZLUK_ENTRY_NOT_FOUND");
    }
    const isMod = author.rank === "moderator" || author.rank === "admin";
    if (existing.authorId !== author.id && !isMod) {
      throw new Error("SOZLUK_FORBIDDEN");
    }
    const deleted = await softDeleteEntryRecord(tx, validId);
    if (!deleted) {
      throw new Error("SOZLUK_ENTRY_NOT_FOUND");
    }
    return deleted;
  });
}

export async function voteSozlukEntry(
  author: SozlukSessionAuthor,
  entryId: string,
  rawValue: number,
) {
  assertAuthorActive(author);
  const validId = assertEntryUuid(entryId);
  const { value } = voteEntrySchema.parse({ value: rawValue });
  return withTransaction(async (tx) => {
    const existing = await findEntryById(tx, validId);
    if (!existing || existing.status !== "published") {
      throw new Error("SOZLUK_ENTRY_NOT_FOUND");
    }
    if (existing.authorId === author.id) {
      throw new Error("SOZLUK_SELF_VOTE_FORBIDDEN");
    }
    return upsertEntryVote(tx, validId, author.id, value);
  });
}

export async function favoriteSozlukEntry(
  author: SozlukSessionAuthor,
  entryId: string,
) {
  assertAuthorActive(author);
  const validId = assertEntryUuid(entryId);
  return withTransaction(async (tx) => {
    const existing = await findEntryById(tx, validId);
    if (!existing || existing.status !== "published") {
      throw new Error("SOZLUK_ENTRY_NOT_FOUND");
    }
    return toggleEntryFavorite(tx, validId, author.id);
  });
}

export async function reportSozlukEntry(
  author: SozlukSessionAuthor,
  entryId: string,
  raw: ReportEntryInput,
) {
  assertAuthorActive(author);
  const validId = assertEntryUuid(entryId);
  const input = reportEntrySchema.parse(raw);
  return withTransaction(async (tx) => {
    const existing = await findEntryById(tx, validId);
    if (!existing || existing.status === "deleted") {
      throw new Error("SOZLUK_ENTRY_NOT_FOUND");
    }
    return insertEntryReport(tx, {
      entryId: validId,
      reporterAuthorId: author.id,
      reason: input.reason,
      note: input.note ?? "",
    });
  });
}

export async function searchSozlukTopics(query: string) {
  const trimmed = query.trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
  if (trimmed.length < 2) return [];
  const normalized = trimmed.toLocaleLowerCase("tr");
  return searchCache.getOrLoad(`search:${normalized}`, () =>
    searchTopicsByQuery(getSozlukDatabase(), trimmed, 15),
  );
}

export async function getSozlukRandomSlug() {
  const pool = await cachedRead("random-topic-pool", () =>
    listRandomTopicSlugPool(getSozlukDatabase(), 200),
  );
  if (pool.length === 0) return null;
  return pool[randomInt(pool.length)] ?? null;
}
