-- ===== 招待リンクの追跡 =====
-- invite_links: メンバーが生成した専用招待リンクの対応表。
-- Discord 上の作成者は Bot になるため、「誰のリンクか」はここで引く。
-- 1人1件の運用はアクセサ側の検索（owner 検索）で担保する。
CREATE TABLE IF NOT EXISTS invite_links (
    guild_id TEXT NOT NULL,
    code TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (guild_id, code)
);
CREATE INDEX IF NOT EXISTS idx_invite_links_owner ON invite_links(guild_id, owner_id);

-- invite_joins: 招待経由の参加記録。使われたリンクや招待者が
-- 判定できなかった場合は code / inviter_id が NULL になる。
-- left_at が NULL の間はサーバーに在籍中として扱う。
CREATE TABLE IF NOT EXISTS invite_joins (
    join_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    code TEXT,
    inviter_id TEXT,
    joined_at TEXT NOT NULL,
    left_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_invite_joins_guild ON invite_joins(guild_id, joined_at);
CREATE INDEX IF NOT EXISTS idx_invite_joins_inviter ON invite_joins(guild_id, inviter_id);
