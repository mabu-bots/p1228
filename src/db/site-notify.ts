// ==========================================
// 📮 サイト通知カーソルのアクセサ
// ==========================================
// 📮 月結（公式サイト連携 Bot）が「どこまで通知したか」を種別
// （application / contact）ごとに保持する。行が無い場合は null を
// 返し、初回ポーリングでの初期化（既存分を通知しない）判断に使う。

import type { DbContext } from "./context.js";

// 📮 通知済みカーソルを読む。未初期化なら null。
export function getSiteNotifyCursor(ctx: DbContext, kind: string): number | null {
  const row = ctx.db
    .prepare("SELECT last_id FROM site_notify_cursors WHERE kind = ?")
    .get(kind) as { last_id: number } | undefined;
  return row === undefined ? null : row.last_id;
}

// 📮 通知済みカーソルを進める（upsert）。
export function setSiteNotifyCursor(ctx: DbContext, kind: string, lastId: number): void {
  ctx.db
    .prepare(
      `INSERT INTO site_notify_cursors (kind, last_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(kind) DO UPDATE SET last_id = excluded.last_id, updated_at = excluded.updated_at`,
    )
    .run(kind, lastId, ctx.now());
}
