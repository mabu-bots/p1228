// ==========================================
// 公開版エディションのアクセサ（濫用スコア・高コスト使用量）
// ==========================================
// abuse_scores と premium_usage（migration 006）の読み書き。
// private では呼び出し側が使わないため、既存挙動には影響しない。

import type { DbContext } from "./context.js";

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
