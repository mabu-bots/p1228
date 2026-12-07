// ==========================================
// ポイント・おみくじ・抽選のアクセサ
// ==========================================
// point_accounts / point_ledger / omikuji_draws /
// star_feature_actions の読み書き。旧実装（Go の star_features.go）
// の取引（報酬・抽選・おみくじ）を意味そのままに移したもの。
// 冪等性は旧実装と同じく event_key（point_ledger）と
// star_feature_actions の保存結果で担保する。

import type { DbContext } from "./context.js";
import { formatUtcTimestamp } from "./context.js";
import type {
  OmikujiDrawRow,
  PointAccountRow,
  PointLedgerRow,
  StarFeatureActionRow,
} from "./rows.js";

export interface PointResult {
  balance: number;
  earned: number;
}

// ------------------------------------------
// ポイント口座と台帳（素の読み書き）
// ------------------------------------------

// 口座行を取得する（無ければ null）。
export function getPointAccountRow(
  ctx: DbContext,
  guildId: string,
  userId: string,
): PointAccountRow | null {
  return (
    (ctx.db
      .prepare("SELECT * FROM point_accounts WHERE guild_id = ? AND user_id = ?")
      .get(guildId, userId) as PointAccountRow | undefined) ?? null
  );
}

// 残高だけを取得する。口座が無い場合は 0（旧 GetPointAccount 相当）。
export function getPointBalance(ctx: DbContext, guildId: string, userId: string): number {
  const row = ctx.db
    .prepare("SELECT balance FROM point_accounts WHERE guild_id = ? AND user_id = ?")
    .get(guildId, userId) as { balance: number } | undefined;
  return row?.balance ?? 0;
}

// ギルドの全口座を返す。
export function listPointAccounts(ctx: DbContext, guildId: string): PointAccountRow[] {
  return ctx.db
    .prepare("SELECT * FROM point_accounts WHERE guild_id = ? ORDER BY user_id")
    .all(guildId) as PointAccountRow[];
}

// 台帳を新しい順に返す（件数指定可）。
export function listPointLedger(
  ctx: DbContext,
  guildId: string,
  userId: string,
  limit = 100,
): PointLedgerRow[] {
  return ctx.db
    .prepare(
      "SELECT * FROM point_ledger WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, transaction_id DESC LIMIT ?",
    )
    .all(guildId, userId, limit) as PointLedgerRow[];
}

// event_key で台帳を1件取得する（冪等性の確認用。無ければ null）。
export function getPointLedgerByEventKey(ctx: DbContext, eventKey: string): PointLedgerRow | null {
  return (
    (ctx.db.prepare("SELECT * FROM point_ledger WHERE event_key = ?").get(eventKey) as
      PointLedgerRow | undefined) ?? null
  );
}

// ------------------------------------------
// 機能アクションの冪等性（star_feature_actions）
// ------------------------------------------

// 保存済みの処理結果を取得する（無ければ null）。
export function getStarFeatureAction(
  ctx: DbContext,
  eventKey: string,
): StarFeatureActionRow | null {
  return (
    (ctx.db.prepare("SELECT * FROM star_feature_actions WHERE event_key = ?").get(eventKey) as
      StarFeatureActionRow | undefined) ?? null
  );
}

// 処理結果を保存する。
export function putStarFeatureAction(ctx: DbContext, eventKey: string, resultJson: string): void {
  ctx.db
    .prepare("INSERT INTO star_feature_actions(event_key, result_json, created_at) VALUES(?, ?, ?)")
    .run(eventKey, resultJson, ctx.now());
}

// ------------------------------------------
// メッセージ報酬（旧 EarnPoints 相当）
// ------------------------------------------

// 報酬を付与する。クールダウン・UTC 日次上限・event の冪等性を
// 旧実装と同じ条件で判定し、付与できなければ残高だけを返す。
export function earnPoints(
  ctx: DbContext,
  args: {
    guildId: string;
    userId: string;
    eventId: string;
    points: number;
    cooldownSeconds: number;
    dailyLimit: number;
  },
): PointResult {
  const { guildId, userId, eventId, cooldownSeconds, dailyLimit } = args;
  let { points } = args;
  if (
    guildId === "" ||
    userId === "" ||
    eventId === "" ||
    points < 1 ||
    cooldownSeconds < 0 ||
    dailyLimit < 1
  ) {
    throw new Error("invalid point earning parameters");
  }
  const run = ctx.db.transaction((): PointResult => {
    const current = ctx.nowDate();
    const date = formatUtcTimestamp(current).slice(0, 10);
    const existing = getPointAccountRow(ctx, guildId, userId);
    let balance = existing?.balance ?? 0;
    let earnedToday = existing?.earned_today ?? 0;
    const earnedDate = existing?.earned_date ?? date;
    const lastEarned = existing?.last_earned_at ?? "";
    if (earnedDate !== date) earnedToday = 0;

    // 同じ event の二重付与は台帳の event_key で防ぐ。
    const already = getPointLedgerByEventKey(ctx, `earn:${eventId}`);
    let allowed = already === null && earnedToday < dailyLimit;
    if (allowed && lastEarned !== "") {
      const last = Date.parse(lastEarned);
      if (Number.isNaN(last)) throw new Error(`invalid stored point timestamp: ${lastEarned}`);
      allowed = current.getTime() - last >= cooldownSeconds * 1000;
    }

    let earned = 0;
    if (allowed) {
      if (points > dailyLimit - earnedToday) points = dailyLimit - earnedToday;
      if (points > 0) {
        ctx.db
          .prepare(
            `INSERT INTO point_ledger(transaction_id, event_key, guild_id, user_id, delta, reason, created_at)
             VALUES(?, ?, ?, ?, ?, 'message reward', ?)`,
          )
          .run(ctx.randomId("pt_"), `earn:${eventId}`, guildId, userId, points, ctx.now());
        ctx.db
          .prepare(
            `INSERT INTO point_accounts(guild_id, user_id, balance, earned_today, earned_date, last_earned_at)
             VALUES(?, ?, ?, ?, ?, ?)
             ON CONFLICT(guild_id, user_id) DO UPDATE SET balance = point_accounts.balance + excluded.balance,
               earned_today = excluded.earned_today, earned_date = excluded.earned_date,
               last_earned_at = excluded.last_earned_at`,
          )
          .run(guildId, userId, points, earnedToday + points, date, ctx.now());
        balance += points;
        earned = points;
      }
    }
    return { balance, earned };
  });
  return run();
}

// ------------------------------------------
// 抽選（旧 DrawLottery 相当）
// ------------------------------------------

// 抽選を行う。同じ event の再実行は保存済み結果を返す。
export function drawLottery(
  ctx: DbContext,
  args: {
    guildId: string;
    userId: string;
    eventId: string;
    cost: number;
    prize: number;
    chance: number;
  },
): { points: PointResult; won: boolean } {
  const { guildId, userId, eventId, cost, prize, chance } = args;
  if (
    guildId === "" ||
    userId === "" ||
    eventId === "" ||
    cost < 1 ||
    prize < 0 ||
    chance < 0 ||
    chance > 100
  ) {
    throw new Error("invalid lottery parameters");
  }
  const run = ctx.db.transaction((): { points: PointResult; won: boolean } => {
    const saved = getStarFeatureAction(ctx, `lottery:${eventId}`);
    if (saved !== null) {
      const parsed = JSON.parse(saved.result_json) as { points: PointResult; won: boolean };
      return { points: parsed.points, won: parsed.won };
    }
    const account = getPointAccountRow(ctx, guildId, userId);
    if (account === null) throw new Error("insufficient points");
    if (account.balance < cost) {
      throw Object.assign(new Error("insufficient points"), { balance: account.balance });
    }
    const won = ctx.randomInt(100) < chance;
    const reward = won ? -cost + prize : -cost;
    const reason = won ? "lottery:won" : "lottery:lost";
    ctx.db
      .prepare(
        `INSERT INTO point_ledger(transaction_id, event_key, guild_id, user_id, delta, reason, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.randomId("pt_"), `lottery:${eventId}`, guildId, userId, reward, reason, ctx.now());
    ctx.db
      .prepare("UPDATE point_accounts SET balance = balance + ? WHERE guild_id = ? AND user_id = ?")
      .run(reward, guildId, userId);
    const points: PointResult = { balance: account.balance + reward, earned: 0 };
    putStarFeatureAction(ctx, `lottery:${eventId}`, JSON.stringify({ points, won }));
    return { points, won };
  });
  return run();
}

// ------------------------------------------
// おみくじ（旧 DrawOmikuji 相当）
// ------------------------------------------

export const OMIKUJI_RESULTS: readonly string[] = [
  "大吉",
  "中吉",
  "小吉",
  "吉",
  "末吉",
  "凶",
] as const;

// その日のおみくじ記録を取得する（無ければ null）。
export function getOmikujiDraw(
  ctx: DbContext,
  guildId: string,
  userId: string,
  drawDate: string,
): OmikujiDrawRow | null {
  return (
    (ctx.db
      .prepare("SELECT * FROM omikuji_draws WHERE guild_id = ? AND user_id = ? AND draw_date = ?")
      .get(guildId, userId, drawDate) as OmikujiDrawRow | undefined) ?? null
  );
}

// ユーザーのおみくじ履歴を新しい順に返す。
export function listOmikujiDraws(
  ctx: DbContext,
  guildId: string,
  userId: string,
): OmikujiDrawRow[] {
  return ctx.db
    .prepare(
      "SELECT * FROM omikuji_draws WHERE guild_id = ? AND user_id = ? ORDER BY draw_date DESC",
    )
    .all(guildId, userId) as OmikujiDrawRow[];
}

// おみくじを引く。UTC 日付で1日1回。同じ event の再実行は
// 保存済み結果を返す。既に引いている場合は例外にする。
export function drawOmikuji(
  ctx: DbContext,
  args: { guildId: string; userId: string; eventId: string },
): string {
  const { guildId, userId, eventId } = args;
  if (guildId === "" || userId === "" || eventId === "") {
    throw new Error("guild_id, user_id and event_id are required");
  }
  const result = OMIKUJI_RESULTS[ctx.randomInt(OMIKUJI_RESULTS.length)] ?? "吉";
  const run = ctx.db.transaction((): string => {
    const saved = getStarFeatureAction(ctx, `omikuji:${eventId}`);
    if (saved !== null) {
      const parsed = JSON.parse(saved.result_json) as { fortune: string };
      return parsed.fortune;
    }
    const date = formatUtcTimestamp(ctx.nowDate()).slice(0, 10);
    try {
      ctx.db
        .prepare(
          "INSERT INTO omikuji_draws(guild_id, user_id, draw_date, result) VALUES(?, ?, ?, ?)",
        )
        .run(guildId, userId, date, result);
    } catch (error) {
      if (error instanceof Error && error.message.toLowerCase().includes("unique")) {
        throw new Error("omikuji already drawn today");
      }
      throw error;
    }
    ctx.db
      .prepare(
        `INSERT INTO point_ledger(transaction_id, event_key, guild_id, user_id, delta, reason, created_at)
         VALUES(?, ?, ?, ?, 0, 'omikuji', ?)`,
      )
      .run(ctx.randomId("pt_"), `omikuji:${eventId}`, guildId, userId, ctx.now());
    putStarFeatureAction(ctx, `omikuji:${eventId}`, JSON.stringify({ fortune: result }));
    return result;
  });
  return run();
}

// ------------------------------------------
// ミニゲームの決済と集計（suzushiro 移植分）
// ------------------------------------------
// suzushiro の users / game_logs テーブルは持ち込まず、結果は
// point_ledger へ reason `game:<ゲーム>:<結果>` で記録し、
// point_accounts の残高と一体で管理する（通貨を二重にしない）。
// suzushiro の初期残高 100pt は採用しない: p1228 の口座は
// メッセージ報酬等で開設される既存残高が正であり、ゲーム専用の
// 初期付与をすると既存経済と混ざるため（DESIGN の判断記録参照）。
// 残高不足（結果適用後に負数になる場合）は suzushiro と同じく
// 記録ごと拒否する。

export type GameOutcome = "win" | "lose" | "draw" | "jackpot";

export interface GameSettlement {
  balance: number;
  delta: number;
}

// 台帳 reason からゲーム記録を分解する。ゲーム記録でなければ null。
export function parseGameReason(
  reason: string,
): { game: string; outcome: string } | "admin" | null {
  if (reason.startsWith("game-admin:")) return "admin";
  const match = /^game:([a-z]+):(win|lose|draw|jackpot)$/.exec(reason);
  if (!match) return null;
  return { game: match[1]!, outcome: match[2]! };
}

// 口座へ delta を適用する共通処理（口座が無ければ作る）。
function applyDelta(
  ctx: DbContext,
  guildId: string,
  userId: string,
  eventKey: string,
  delta: number,
  reason: string,
): number {
  const existing = getPointAccountRow(ctx, guildId, userId);
  const before = existing?.balance ?? 0;
  const after = before + delta;
  if (after < 0) {
    throw Object.assign(new Error("insufficient points"), { balance: before });
  }
  ctx.db
    .prepare(
      `INSERT INTO point_ledger(transaction_id, event_key, guild_id, user_id, delta, reason, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.randomId("pt_"), eventKey, guildId, userId, delta, reason, ctx.now());
  if (existing) {
    ctx.db
      .prepare("UPDATE point_accounts SET balance = ? WHERE guild_id = ? AND user_id = ?")
      .run(after, guildId, userId);
  } else {
    ctx.db
      .prepare("INSERT INTO point_accounts(guild_id, user_id, balance) VALUES(?, ?, ?)")
      .run(guildId, userId, after);
  }
  return after;
}

// ゲーム1回の結果を決済する。同じ event の再実行は保存済み結果を返す。
export function settleGame(
  ctx: DbContext,
  args: {
    guildId: string;
    userId: string;
    eventId: string;
    game: string;
    outcome: GameOutcome;
    delta: number;
  },
): GameSettlement {
  const { guildId, userId, eventId, game, outcome, delta } = args;
  if (guildId === "" || userId === "" || eventId === "" || game === "") {
    throw new Error("invalid game settlement parameters");
  }
  const run = ctx.db.transaction((): GameSettlement => {
    const saved = getStarFeatureAction(ctx, `game:${eventId}`);
    if (saved !== null) return JSON.parse(saved.result_json) as GameSettlement;
    const balance = applyDelta(
      ctx,
      guildId,
      userId,
      `game:${eventId}`,
      delta,
      `game:${game}:${outcome}`,
    );
    const settlement: GameSettlement = { balance, delta };
    putStarFeatureAction(ctx, `game:${eventId}`, JSON.stringify(settlement));
    return settlement;
  });
  return run();
}

// 管理者によるポイント調整（/game-points）。理由は台帳 reason へ
// `game-admin:<理由>` として残す。同じ event の再実行は冪等。
export function adjustGamePoints(
  ctx: DbContext,
  args: { guildId: string; userId: string; eventId: string; amount: number; reason: string },
): GameSettlement & { before: number } {
  const { guildId, userId, eventId, amount, reason } = args;
  if (guildId === "" || userId === "" || eventId === "" || !Number.isInteger(amount)) {
    throw new Error("invalid game point adjustment parameters");
  }
  const run = ctx.db.transaction((): GameSettlement & { before: number } => {
    const saved = getStarFeatureAction(ctx, `game-admin:${eventId}`);
    if (saved !== null) return JSON.parse(saved.result_json) as GameSettlement & { before: number };
    const before = getPointBalance(ctx, guildId, userId);
    const balance = applyDelta(
      ctx,
      guildId,
      userId,
      `game-admin:${eventId}`,
      amount,
      `game-admin:${reason.slice(0, 200)}`,
    );
    const result = { balance, delta: amount, before };
    putStarFeatureAction(ctx, `game-admin:${eventId}`, JSON.stringify(result));
    return result;
  });
  return run();
}

export interface GameProfile {
  balance: number;
  games: number;
  wins: number;
  losses: number;
  draws: number;
}

// ゲームの戦績を台帳から集計する（プロフィール用）。
export function getGameProfile(ctx: DbContext, guildId: string, userId: string): GameProfile {
  const rows = ctx.db
    .prepare(
      "SELECT reason FROM point_ledger WHERE guild_id = ? AND user_id = ? AND reason LIKE 'game:%'",
    )
    .all(guildId, userId) as { reason: string }[];
  const profile: GameProfile = {
    balance: getPointBalance(ctx, guildId, userId),
    games: 0,
    wins: 0,
    losses: 0,
    draws: 0,
  };
  for (const row of rows) {
    const parsed = parseGameReason(row.reason);
    if (parsed === null || parsed === "admin") continue;
    profile.games++;
    if (parsed.outcome === "win" || parsed.outcome === "jackpot") profile.wins++;
    else if (parsed.outcome === "lose") profile.losses++;
    else if (parsed.outcome === "draw") profile.draws++;
  }
  return profile;
}

export interface GameRankingRow {
  userId: string;
  balance: number;
  games: number;
  wins: number;
}

// ランキング（残高降順、同点は勝利数降順→プレイ回数昇順。
// suzushiro の getRanking と同じ並び）。
export function getGameRanking(ctx: DbContext, guildId: string, limit = 10): GameRankingRow[] {
  const accounts = listPointAccounts(ctx, guildId);
  const rows: GameRankingRow[] = accounts.map((account) => {
    const profile = getGameProfile(ctx, guildId, account.user_id);
    return {
      userId: account.user_id,
      balance: account.balance,
      games: profile.games,
      wins: profile.wins,
    };
  });
  rows.sort((a, b) => b.balance - a.balance || b.wins - a.wins || a.games - b.games);
  return rows.slice(0, Math.max(1, Math.min(limit, 100)));
}

export interface GameLedgerEntry {
  userId: string;
  delta: number;
  reason: string;
  createdAt: string;
  game: string | null;
  outcome: string | null;
  adminReason: string | null;
}

// ゲーム関係の台帳を新しい順に返す（/game-logs 用。ゲーム名で
// 絞り込み可。管理調整は game='system' として扱う）。
export function listGameLedger(
  ctx: DbContext,
  guildId: string,
  filter: { userId?: string; game?: string; limit?: number } = {},
): GameLedgerEntry[] {
  let sql =
    "SELECT user_id, delta, reason, created_at FROM point_ledger WHERE guild_id = ? AND (reason LIKE 'game:%' OR reason LIKE 'game-admin:%')";
  const params: (string | number)[] = [guildId];
  if (filter.userId) {
    sql += " AND user_id = ?";
    params.push(filter.userId);
  }
  if (filter.game === "system") {
    sql += " AND reason LIKE 'game-admin:%'";
  } else if (filter.game) {
    sql += " AND reason LIKE ?";
    params.push(`game:${filter.game}:%`);
  }
  sql += " ORDER BY created_at DESC, transaction_id DESC LIMIT ?";
  params.push(Math.max(1, Math.min(filter.limit ?? 20, 100)));
  const rows = ctx.db.prepare(sql).all(...params) as {
    user_id: string;
    delta: number;
    reason: string;
    created_at: string;
  }[];
  return rows.map((row) => {
    const parsed = parseGameReason(row.reason);
    return {
      userId: row.user_id,
      delta: row.delta,
      reason: row.reason,
      createdAt: row.created_at,
      game:
        parsed !== null && parsed !== "admin" ? parsed.game : parsed === "admin" ? "system" : null,
      outcome:
        parsed !== null && parsed !== "admin"
          ? parsed.outcome
          : parsed === "admin"
            ? "admin_adjustment"
            : null,
      adminReason: parsed === "admin" ? row.reason.slice("game-admin:".length) : null,
    };
  });
}

export interface GameStatsRow {
  game: string;
  games: number;
  wins: number;
  losses: number;
  draws: number;
  points: number;
}

export interface GameStats {
  total: { games: number; users: number; points: number };
  byGame: GameStatsRow[];
}

// ゲーム統計（/game-stats 用。管理調整は集計から除く）。
export function getGameStats(ctx: DbContext, guildId: string): GameStats {
  const rows = ctx.db
    .prepare(
      "SELECT user_id, delta, reason FROM point_ledger WHERE guild_id = ? AND reason LIKE 'game:%'",
    )
    .all(guildId) as { user_id: string; delta: number; reason: string }[];
  const byGame = new Map<string, GameStatsRow>();
  const users = new Set<string>();
  let totalPoints = 0;
  for (const row of rows) {
    const parsed = parseGameReason(row.reason);
    if (parsed === null || parsed === "admin") continue;
    users.add(row.user_id);
    totalPoints += row.delta;
    let stat = byGame.get(parsed.game);
    if (!stat) {
      stat = { game: parsed.game, games: 0, wins: 0, losses: 0, draws: 0, points: 0 };
      byGame.set(parsed.game, stat);
    }
    stat.games++;
    stat.points += row.delta;
    if (parsed.outcome === "win" || parsed.outcome === "jackpot") stat.wins++;
    else if (parsed.outcome === "lose") stat.losses++;
    else if (parsed.outcome === "draw") stat.draws++;
  }
  return {
    total: { games: rows.length, users: users.size, points: totalPoints },
    byGame: [...byGame.values()].sort((a, b) => b.games - a.games),
  };
}
