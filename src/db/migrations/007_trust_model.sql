-- ===== 信頼モデルのリスト =====
-- trusted_guilds: 既定の信頼済みギルド（夜凪）に加えて、オーナーが
-- 信頼済みにしたギルドを保持する。ここに無いギルドは未信頼
-- （監視下）として扱う。
CREATE TABLE IF NOT EXISTS trusted_guilds (
    guild_id TEXT PRIMARY KEY,
    added_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

-- blocked_guilds: オーナーが退出を決めたギルド。再追加されても
-- 各 Bot が即時に退出する。
CREATE TABLE IF NOT EXISTS blocked_guilds (
    guild_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
