// ==========================================
// 招待リンク追跡のアクセサ（migration 008）
// ==========================================
// 専用招待リンクの対応表（invite_links）と、招待経由の参加記録
// （invite_joins）の読み書き。レコード型は epoch ミリ秒で公開し、
// DB の固定幅 UTC 文字列との変換はこのファイルの中で行う。

import { formatUtcTimestamp, type DbContext } from "./context.js";

// ------------------------------------------
// レコード型（公開形: 時刻は epoch ミリ秒）
// ------------------------------------------

export interface InviteLinkRecord {
  guildId: string;
  code: string;
  ownerId: string;
  channelId: string;
  createdAt: number; // epoch ms
}

export interface InviteJoinRecord {
  id: string;
  guildId: string;
  memberId: string;
  code: string | null;
  inviterId: string | null;
  joinedAt: number; // epoch ms
  leftAt: number | null; // epoch ms
}

// 参加記録の保持上限（ギルドごと）。超えたら退出済みの古い記録
// から間引く（移植元 store.ts の trimJoins と同じ規則）。
export const INVITE_JOINS_CAP = 5000;

// ------------------------------------------
// 時刻変換
// ------------------------------------------

function toDbTimestamp(epochMs: number): string {
  return formatUtcTimestamp(new Date(epochMs));
}

function fromDbTimestamp(value: string): number {
  // DB の時刻は小数部9桁の固定幅形式。Date.parse がそのまま扱える
  // よう、小数部をミリ秒の3桁へ丸めてから解釈する。
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d+)Z$/.exec(value);
  if (match === null) return Date.parse(value);
  return Date.parse(`${match[1]}.${(match[2] ?? "0").slice(0, 3).padEnd(3, "0")}Z`);
}

// ------------------------------------------
// 行からレコードへの変換
// ------------------------------------------

interface InviteLinkRow {
  guild_id: string;
  code: string;
  owner_id: string;
  channel_id: string;
  created_at: string;
}

interface InviteJoinRow {
  join_id: string;
  guild_id: string;
  member_id: string;
  code: string | null;
  inviter_id: string | null;
  joined_at: string;
  left_at: string | null;
}

function linkFromRow(row: InviteLinkRow): InviteLinkRecord {
  return {
    guildId: row.guild_id,
    code: row.code,
    ownerId: row.owner_id,
    channelId: row.channel_id,
    createdAt: fromDbTimestamp(row.created_at),
  };
}

function joinFromRow(row: InviteJoinRow): InviteJoinRecord {
  return {
    id: row.join_id,
    guildId: row.guild_id,
    memberId: row.member_id,
    code: row.code,
    inviterId: row.inviter_id,
    joinedAt: fromDbTimestamp(row.joined_at),
    leftAt: row.left_at === null ? null : fromDbTimestamp(row.left_at),
  };
}

const LINK_COLUMNS = "guild_id, code, owner_id, channel_id, created_at";
const JOIN_COLUMNS = "join_id, guild_id, member_id, code, inviter_id, joined_at, left_at";

// ------------------------------------------
// 招待リンク対応表
// ------------------------------------------

// そのメンバーがそのギルドで生成した専用リンク（1人1件）。
// 無ければ null。
export function getInviteLinkByOwner(
  ctx: DbContext,
  guildId: string,
  ownerId: string,
): InviteLinkRecord | null {
  const row = ctx.db
    .prepare(`SELECT ${LINK_COLUMNS} FROM invite_links WHERE guild_id = ? AND owner_id = ?`)
    .get(guildId, ownerId) as InviteLinkRow | undefined;
  return row === undefined ? null : linkFromRow(row);
}

// コードから専用リンクを引く。無ければ null。
export function getInviteLinkByCode(
  ctx: DbContext,
  guildId: string,
  code: string,
): InviteLinkRecord | null {
  const row = ctx.db
    .prepare(`SELECT ${LINK_COLUMNS} FROM invite_links WHERE guild_id = ? AND code = ?`)
    .get(guildId, code) as InviteLinkRow | undefined;
  return row === undefined ? null : linkFromRow(row);
}

// そのギルドの専用リンクの一覧。
export function listInviteLinks(ctx: DbContext, guildId: string): InviteLinkRecord[] {
  const rows = ctx.db
    .prepare(`SELECT ${LINK_COLUMNS} FROM invite_links WHERE guild_id = ? ORDER BY code`)
    .all(guildId) as InviteLinkRow[];
  return rows.map(linkFromRow);
}

// 専用リンクを登録する。(guild_id, code) が既にあれば上書きする。
export function addInviteLink(ctx: DbContext, link: InviteLinkRecord): void {
  ctx.db
    .prepare(
      `INSERT INTO invite_links (guild_id, code, owner_id, channel_id, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(guild_id, code) DO UPDATE SET
         owner_id = excluded.owner_id,
         channel_id = excluded.channel_id,
         created_at = excluded.created_at`,
    )
    .run(link.guildId, link.code, link.ownerId, link.channelId, toDbTimestamp(link.createdAt));
}

// 専用リンクを削除する。消えたら true。
export function removeInviteLink(ctx: DbContext, guildId: string, code: string): boolean {
  const result = ctx.db
    .prepare("DELETE FROM invite_links WHERE guild_id = ? AND code = ?")
    .run(guildId, code);
  return result.changes > 0;
}

// ------------------------------------------
// 参加記録
// ------------------------------------------

// 参加記録を追加し、そのギルドの記録を保持上限へ間引く。
export function recordInviteJoin(ctx: DbContext, join: InviteJoinRecord): void {
  ctx.db
    .prepare(
      `INSERT INTO invite_joins (join_id, guild_id, member_id, code, inviter_id, joined_at, left_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      join.id,
      join.guildId,
      join.memberId,
      join.code,
      join.inviterId,
      toDbTimestamp(join.joinedAt),
      join.leftAt === null ? null : toDbTimestamp(join.leftAt),
    );
  trimInviteJoins(ctx, join.guildId);
}

// 保持上限を超えた分を間引く。退出済みの古い記録から先に落とし、
// それでも足りなければ最も古い記録から落とす。
function trimInviteJoins(ctx: DbContext, guildId: string): void {
  const row = ctx.db
    .prepare("SELECT COUNT(*) AS count FROM invite_joins WHERE guild_id = ?")
    .get(guildId) as { count: number };
  if (row.count <= INVITE_JOINS_CAP) return;
  const overflow = row.count - INVITE_JOINS_CAP;

  const droppable = ctx.db
    .prepare(
      `SELECT join_id FROM invite_joins
       WHERE guild_id = ? AND left_at IS NOT NULL
       ORDER BY joined_at ASC, join_id ASC LIMIT ?`,
    )
    .all(guildId, overflow) as { join_id: string }[];
  const dropIds = droppable.map((r) => r.join_id);

  if (dropIds.length < overflow) {
    const placeholders = dropIds.map(() => "?").join(", ");
    const rest = ctx.db
      .prepare(
        dropIds.length > 0
          ? `SELECT join_id FROM invite_joins
             WHERE guild_id = ? AND join_id NOT IN (${placeholders})
             ORDER BY joined_at ASC, join_id ASC LIMIT ?`
          : `SELECT join_id FROM invite_joins
             WHERE guild_id = ?
             ORDER BY joined_at ASC, join_id ASC LIMIT ?`,
      )
      .all(guildId, ...dropIds, overflow - dropIds.length) as { join_id: string }[];
    dropIds.push(...rest.map((r) => r.join_id));
  }

  const deleteStmt = ctx.db.prepare("DELETE FROM invite_joins WHERE join_id = ?");
  for (const id of dropIds) deleteStmt.run(id);
}

// 退出したメンバーの、まだ開いている最新の参加記録を閉じる。
// 閉じた記録（leftAt 設定後）を返す。無ければ null。
export function closeInviteJoin(
  ctx: DbContext,
  guildId: string,
  memberId: string,
  leftAt: number,
): InviteJoinRecord | null {
  const row = ctx.db
    .prepare(
      `SELECT ${JOIN_COLUMNS} FROM invite_joins
       WHERE guild_id = ? AND member_id = ? AND left_at IS NULL
       ORDER BY joined_at DESC, join_id DESC LIMIT 1`,
    )
    .get(guildId, memberId) as InviteJoinRow | undefined;
  if (row === undefined) return null;
  ctx.db
    .prepare("UPDATE invite_joins SET left_at = ? WHERE join_id = ?")
    .run(toDbTimestamp(leftAt), row.join_id);
  return joinFromRow({ ...row, left_at: toDbTimestamp(leftAt) });
}

// そのギルドの参加記録を joined_at 昇順で返す。
export function listInviteJoins(ctx: DbContext, guildId: string): InviteJoinRecord[] {
  const rows = ctx.db
    .prepare(
      `SELECT ${JOIN_COLUMNS} FROM invite_joins WHERE guild_id = ? ORDER BY joined_at ASC, join_id ASC`,
    )
    .all(guildId) as InviteJoinRow[];
  return rows.map(joinFromRow);
}

// そのギルドの最近の参加記録を joined_at 降順で limit 件返す。
export function recentInviteJoins(
  ctx: DbContext,
  guildId: string,
  limit: number,
): InviteJoinRecord[] {
  const rows = ctx.db
    .prepare(
      `SELECT ${JOIN_COLUMNS} FROM invite_joins
       WHERE guild_id = ? ORDER BY joined_at DESC, join_id DESC LIMIT ?`,
    )
    .all(guildId, limit) as InviteJoinRow[];
  return rows.map(joinFromRow);
}
