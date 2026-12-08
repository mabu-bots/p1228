// ==========================================
// 招待リンクの判定と集計（純粋ロジック）
// ==========================================
// Discord API に触れない部分をここに集約する。誰の招待リンクが
// 使われたかの判定は「参加前後で使用回数が増えた招待リンクを探す」
// 方式で、スナップショット同士の差分として計算する（テスト可能に
// するため、discord.js のオブジェクトには依存しない形で持つ）。
// 移植元 invite-tracker-bot の invites.ts から移した。

import type { InviteJoinRecord, InviteLinkRecord } from "../db/invites.js";

// ------------------------------------------
// 記録の形
// ------------------------------------------

// ある時点での招待リンク1件の状態。
export interface InviteSnapshotEntry {
  code: string;
  // 使用回数（Discord が数える累計）
  uses: number;
  // Discord 上でその招待を作ったユーザー（Bot が作った場合は Bot 自身）
  inviterId: string | null;
  // 招待先チャンネル
  channelId: string | null;
}

// ------------------------------------------
// 使用された招待リンクの判定
// ------------------------------------------

// 参加前（before）と参加後（after）のスナップショットを比べ、
// 使用回数が増えた招待リンクを返す。複数増えていた場合は増加分が
// 最も大きいものを返す（同時参加などで厳密に1件へ絞れない場合の
// 次善策）。増えたものが無ければ null（バニティ URL や、Bot が
// 見ていない間に作られて使われたリンクなど）。
export function findUsedInvite(
  before: ReadonlyMap<string, InviteSnapshotEntry>,
  after: ReadonlyMap<string, InviteSnapshotEntry>,
): InviteSnapshotEntry | null {
  let best: InviteSnapshotEntry | null = null;
  let bestDelta = 0;
  for (const entry of after.values()) {
    const prevUses = before.get(entry.code)?.uses ?? 0;
    const delta = entry.uses - prevUses;
    if (delta > bestDelta) {
      best = entry;
      bestDelta = delta;
    }
  }
  return best;
}

// 招待リンクの持ち主を決める。Bot 経由で生成されたリンクは
// 対応表（links）の持ち主が招待者。それ以外は Discord 上の作成者。
export function resolveInviterId(
  entry: InviteSnapshotEntry,
  links: readonly InviteLinkRecord[],
): string | null {
  const link = links.find((l) => l.code === entry.code);
  if (link) return link.ownerId;
  return entry.inviterId;
}

// 招待リンクが作成されたときの通知内容を決める。メンバーが
// 自分で作ったリンクは作成者を通知する。Bot 自身が作ったリンクは
// 専用リンク生成の処理側が持ち主つきで通知するため、ここでは
// 対象外（null）にして二重通知を防ぐ。作成者が不明なら通知しない。
export function inviteCreatedNotice(
  entry: InviteSnapshotEntry,
  selfUserId: string | null,
): { creatorId: string } | null {
  if (!entry.inviterId) return null;
  if (selfUserId && entry.inviterId === selfUserId) return null;
  return { creatorId: entry.inviterId };
}

// ------------------------------------------
// 集計
// ------------------------------------------

export interface InviteStats {
  // 累計の招待参加数
  total: number;
  // いまもサーバーに残っている人数
  active: number;
  // 参加後に退出した人数
  left: number;
}

// 1人分の招待実績を集計する。
export function computeStats(
  joins: readonly InviteJoinRecord[],
  guildId: string,
  userId: string,
): InviteStats {
  const mine = joins.filter((j) => j.guildId === guildId && j.inviterId === userId);
  const left = mine.filter((j) => j.leftAt !== null).length;
  return { total: mine.length, active: mine.length - left, left };
}

export interface RankingEntry extends InviteStats {
  userId: string;
}

// サーバーの招待ランキングを作る。在籍中の人数が多い順、
// 同数なら累計が多い順、それも同数ならユーザー ID 順で安定させる。
export function computeRanking(
  joins: readonly InviteJoinRecord[],
  guildId: string,
  limit = 10,
): RankingEntry[] {
  const userIds = new Set<string>();
  for (const join of joins) {
    if (join.guildId === guildId && join.inviterId) userIds.add(join.inviterId);
  }
  const entries = [...userIds].map((userId) => ({
    userId,
    ...computeStats(joins, guildId, userId),
  }));
  entries.sort(
    (a, b) => b.active - a.active || b.total - a.total || a.userId.localeCompare(b.userId),
  );
  return entries.slice(0, limit);
}
