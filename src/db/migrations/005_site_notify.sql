-- ===== サイト通知のカーソル =====
-- 月結（公式サイト連携）が通知済みの最新 ID を種別ごとに保持する。
-- 行が無い種別は「未初期化」で、初回ポーリング時に既存分を通知せず
-- 最新位置へ合わせる（過去分の通知スパム防止）。
CREATE TABLE IF NOT EXISTS site_notify_cursors (
    kind TEXT PRIMARY KEY,
    last_id INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
