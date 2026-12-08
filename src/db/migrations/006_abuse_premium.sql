-- ===== 信頼モデルの濫用対策 =====
-- abuse_scores: ギルド＋ユーザーごとの濫用スコア（未信頼ギルドでのみ使用）。
-- ギルドの段階はギルド内の合計スコアから決める。
CREATE TABLE IF NOT EXISTS abuse_scores (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    score INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
);

-- premium_usage: 高コスト機能の日次使用量（未信頼ギルドでのみ使用）。
-- day は JST の YYYY-MM-DD、kind は ai / readaloud、amount は
-- ai が回数・readaloud が文字数。
CREATE TABLE IF NOT EXISTS premium_usage (
    guild_id TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, day, kind)
);
