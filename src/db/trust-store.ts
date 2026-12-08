// ==========================================
// 信頼モデルのアクセサ
// ==========================================
// 信頼リスト・ギルドブラックリスト（migration 007）と、濫用
// スコア・高コスト使用量（migration 006）の読み書き。
// 信頼判定では既定の信頼済みギルド（夜凪）を常に含める。

import { DEFAULT_TRUSTED_GUILD_ID, isDefaultTrustedGuild } from "../trust.js";
import type { DbContext } from "./context.js";

// ------------------------------------------
// 行型
// ------------------------------------------

export interface TrustedGuildEntry {
  guild_id: string;
  added_by: string;
  created_at: string;
  // 既定の信頼済みギルドなら true（DB 行ではなく定数由来）
  is_default: boolean;
}

export interface BlockedGuildEntry {
  guild_id: string;
  reason: string;
  added_by: string;
  created_at: string;
}

export interface AbuseScoreEntry {
  guild_id: string;
  user_id: string;
  score: number;
  updated_at: string;
}

export interface GuildAbuseTotalEntry {
  guild_id: string;
  total: number;
  user_count: number;
}

// ------------------------------------------
// 信頼リスト
// ------------------------------------------

// そのギルドが信頼済みかどうか（既定ギルドは常に対象）。
export function isTrustedGuild(ctx: DbContext, guildId: string): boolean {
  if (isDefaultTrustedGuild(guildId)) return true;
  const row = ctx.db
    .prepare("SELECT guild_id FROM trusted_guilds WHERE guild_id = ?")
    .get(guildId) as { guild_id: string } | undefined;
  return row !== undefined;
}

// 信頼済みギルドの一覧（既定ギルドを先頭に含める）。
export function listTrustedGuilds(ctx: DbContext): TrustedGuildEntry[] {
  const rows = ctx.db
    .prepare("SELECT guild_id, added_by, created_at FROM trusted_guilds ORDER BY guild_id")
    .all() as { guild_id: string; added_by: string; created_at: string }[];
  const entries: TrustedGuildEntry[] = [
    {
      guild_id: DEFAULT_TRUSTED_GUILD_ID,
      added_by: "",
      created_at: "",
      is_default: true,
    },
  ];
  for (const row of rows) {
    if (row.guild_id === DEFAULT_TRUSTED_GUILD_ID) continue;
    entries.push({ ...row, is_default: false });
  }
  return entries;
}

// 信頼リストへ追加する。既に信頼済みなら false。
export function addTrustedGuild(ctx: DbContext, guildId: string, addedBy: string): boolean {
  if (isTrustedGuild(ctx, guildId)) return false;
  ctx.db
    .prepare("INSERT INTO trusted_guilds (guild_id, added_by, created_at) VALUES (?, ?, ?)")
    .run(guildId, addedBy, ctx.now());
  return true;
}

// 信頼リストから外す。既定ギルドは外せないため false。
export function removeTrustedGuild(ctx: DbContext, guildId: string): boolean {
  if (isDefaultTrustedGuild(guildId)) return false;
  const result = ctx.db.prepare("DELETE FROM trusted_guilds WHERE guild_id = ?").run(guildId);
  return result.changes > 0;
}

// ------------------------------------------
// ギルドブラックリスト
// ------------------------------------------

// そのギルドがブラックリスト登録済みかどうか。
export function isBlockedGuild(ctx: DbContext, guildId: string): boolean {
  const row = ctx.db
    .prepare("SELECT guild_id FROM blocked_guilds WHERE guild_id = ?")
    .get(guildId) as { guild_id: string } | undefined;
  return row !== undefined;
}

// ブラックリストの一覧。
export function listBlockedGuilds(ctx: DbContext): BlockedGuildEntry[] {
  return ctx.db
    .prepare("SELECT guild_id, reason, added_by, created_at FROM blocked_guilds ORDER BY guild_id")
    .all() as BlockedGuildEntry[];
}

// ブラックリストへ登録する。既定ギルドは登録できない。
// 既に登録済みなら理由と登録者を上書きする。
export function blockGuild(
  ctx: DbContext,
  guildId: string,
  reason: string,
  addedBy: string,
): boolean {
  if (isDefaultTrustedGuild(guildId)) return false;
  ctx.db
    .prepare(
      `INSERT INTO blocked_guilds (guild_id, reason, added_by, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET
         reason = excluded.reason,
         added_by = excluded.added_by`,
    )
    .run(guildId, reason, addedBy, ctx.now());
  return true;
}

// ブラックリストから外す。登録が無ければ false。
export function unblockGuild(ctx: DbContext, guildId: string): boolean {
  const result = ctx.db.prepare("DELETE FROM blocked_guilds WHERE guild_id = ?").run(guildId);
  return result.changes > 0;
}

// ------------------------------------------
// 濫用スコア
// ------------------------------------------

// スコアを加算し、加算後のそのユーザーのスコアを返す。
export function addAbuseScore(
  ctx: DbContext,
  guildId: string,
  userId: string,
  points: number,
): number {
  ctx.db
    .prepare(
      `INSERT INTO abuse_scores (guild_id, user_id, score, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         score = score + excluded.score,
         updated_at = excluded.updated_at`,
    )
    .run(guildId, userId, points, ctx.now());
  return getAbuseScore(ctx, guildId, userId);
}

// そのユーザーのスコアを読む（記録が無ければ 0）。
export function getAbuseScore(ctx: DbContext, guildId: string, userId: string): number {
  const row = ctx.db
    .prepare("SELECT score FROM abuse_scores WHERE guild_id = ? AND user_id = ?")
    .get(guildId, userId) as { score: number } | undefined;
  return row?.score ?? 0;
}

// ギルド内の合計スコアを読む（段階判定用。記録が無ければ 0）。
export function getGuildAbuseTotal(ctx: DbContext, guildId: string): number {
  const row = ctx.db
    .prepare("SELECT COALESCE(SUM(score), 0) AS total FROM abuse_scores WHERE guild_id = ?")
    .get(guildId) as { total: number };
  return row.total;
}

// ギルド内のユーザー別スコア（高い順）。
export function listGuildAbuseScores(ctx: DbContext, guildId: string): AbuseScoreEntry[] {
  return ctx.db
    .prepare(
      "SELECT guild_id, user_id, score, updated_at FROM abuse_scores WHERE guild_id = ? ORDER BY score DESC, user_id",
    )
    .all(guildId) as AbuseScoreEntry[];
}

// スコア記録のあるギルドの合計一覧（高い順）。
export function listGuildAbuseTotals(ctx: DbContext): GuildAbuseTotalEntry[] {
  return ctx.db
    .prepare(
      `SELECT guild_id, COALESCE(SUM(score), 0) AS total, COUNT(*) AS user_count
       FROM abuse_scores GROUP BY guild_id ORDER BY total DESC, guild_id`,
    )
    .all() as GuildAbuseTotalEntry[];
}

// ------------------------------------------
// 高コスト機能の使用量
// ------------------------------------------

// 使用量を加算し、加算後の当日量を返す。
export function addPremiumUsage(
  ctx: DbContext,
  guildId: string,
  day: string,
  kind: string,
  amount: number,
): number {
  ctx.db
    .prepare(
      `INSERT INTO premium_usage (guild_id, day, kind, amount) VALUES (?, ?, ?, ?)
       ON CONFLICT(guild_id, day, kind) DO UPDATE SET amount = amount + excluded.amount`,
    )
    .run(guildId, day, kind, amount);
  return getPremiumUsage(ctx, guildId, day, kind);
}

// 当日の使用量を読む（記録が無ければ 0）。
export function getPremiumUsage(
  ctx: DbContext,
  guildId: string,
  day: string,
  kind: string,
): number {
  const row = ctx.db
    .prepare("SELECT amount FROM premium_usage WHERE guild_id = ? AND day = ? AND kind = ?")
    .get(guildId, day, kind) as { amount: number } | undefined;
  return row?.amount ?? 0;
}
