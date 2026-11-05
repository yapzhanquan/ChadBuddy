/**
 * Which messaging platform a row belongs to, and the one way to find a row by
 * its platform-native id.
 *
 * A Telegram peer id and a WhatsApp wa_id are both strings of digits, so a
 * sourceId alone no longer names a chat: (platform, sourceId) does. Every
 * lookup that used to go through `by_source` goes through here instead, so the
 * pairing is enforced in one place rather than remembered in ten.
 *
 * `platform` is optional on the tables and a missing value means "telegram".
 * Rows written before WhatsApp existed carry no platform at all, and they keep
 * working without a backfill: an index range on `platform` cannot match a
 * missing field, so the Telegram lookups fall back to `by_source` for them.
 * New rows are always written with the platform spelled out, which means the
 * fallback only ever serves old data and shrinks as chats are re-upserted.
 */

import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { DatabaseReader } from "./_generated/server";

export const platformValidator = v.union(v.literal("telegram"), v.literal("whatsapp"));

export type Platform = "telegram" | "whatsapp";

/**
 * The app's name, for the page to show. The page renders this label and never
 * compares it, so "which platform is this client on" stays out of src/.
 */
export const PLATFORM_LABEL: Record<Platform, string> = { telegram: "Telegram", whatsapp: "WhatsApp" };

/** The platform everything was before there was a choice. */
export const DEFAULT_PLATFORM: Platform = "telegram";

export const platformOf = (row: { platform?: Platform }): Platform => row.platform ?? DEFAULT_PLATFORM;

/** A string key for maps and sets that must not confuse two platforms' ids. */
export const sourceKey = (platform: Platform, sourceId: string): string => `${platform}:${sourceId}`;

/*
 * One function per table rather than one generic over the three: Convex's
 * index typing does not survive a union of table names, and three short
 * functions are easier to trust than one cast.
 *
 * The legacy fallback reads `by_source`, which returns at most one row per
 * platform for an id, so `.take(8)` is a ceiling that is never reached.
 */

export async function chatBySource(
  db: DatabaseReader,
  platform: Platform,
  sourceId: string,
): Promise<Doc<"chats"> | null> {
  const row = await db
    .query("chats")
    .withIndex("by_platform_source", (q) => q.eq("platform", platform).eq("sourceId", sourceId))
    .unique();
  if (row || platform !== DEFAULT_PLATFORM) return row;
  const legacy = await db
    .query("chats")
    .withIndex("by_source", (q) => q.eq("sourceId", sourceId))
    .take(8);
  return legacy.find((r) => r.platform === undefined) ?? null;
}

export async function clientBySource(
  db: DatabaseReader,
  platform: Platform,
  sourceId: string,
): Promise<Doc<"clients"> | null> {
  const row = await db
    .query("clients")
    .withIndex("by_platform_source", (q) => q.eq("platform", platform).eq("sourceId", sourceId))
    .unique();
  if (row || platform !== DEFAULT_PLATFORM) return row;
  const legacy = await db
    .query("clients")
    .withIndex("by_source", (q) => q.eq("sourceId", sourceId))
    .take(8);
  return legacy.find((r) => r.platform === undefined) ?? null;
}

export async function ringingBySource(
  db: DatabaseReader,
  platform: Platform,
  sourceId: string,
): Promise<Doc<"ringing"> | null> {
  const row = await db
    .query("ringing")
    .withIndex("by_platform_source", (q) => q.eq("platform", platform).eq("sourceId", sourceId))
    .unique();
  if (row || platform !== DEFAULT_PLATFORM) return row;
  const legacy = await db
    .query("ringing")
    .withIndex("by_source", (q) => q.eq("sourceId", sourceId))
    .take(8);
  return legacy.find((r) => r.platform === undefined) ?? null;
}
