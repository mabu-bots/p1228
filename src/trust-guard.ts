// ==========================================
// ブラックリスト登録済みギルドからの退出監視
// ==========================================
// オーナーが /owner blacklist-add で登録したギルドからは、全 Bot
// が即時に退出する。各プロセスは GuildCreate（新規追加・再追加）
// で即時に判定し、既に参加しているギルドへの登録にも追随できる
// よう、READY 後は一定間隔で参加中ギルドを走査する。

import { Events, type Client, type Guild } from "discord.js";
import type { Store } from "./db/index.js";
import { logger } from "./logger.js";

// 走査間隔（ミリ秒）。
export const BLOCKED_GUILD_SCAN_MS = 60_000;

// ブラックリスト監視をクライアントへ取り付ける。
export function installBlockedGuildGuard(args: {
  client: Client;
  store: Store;
  botId: string;
}): void {
  const { client, store, botId } = args;

  const leaveIfBlocked = async (guild: Guild): Promise<void> => {
    if (!store.isBlockedGuild(guild.id)) return;
    try {
      await guild.leave();
      logger.warn("blocked_guild_left", { bot_id: botId, guild_id: guild.id });
    } catch (error) {
      logger.error("blocked_guild_leave_failed", {
        bot_id: botId,
        guild_id: guild.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  client.on(Events.GuildCreate, (guild) => {
    void leaveIfBlocked(guild);
  });
  client.once(Events.ClientReady, () => {
    // 起動直後にも1回走査する（GuildCreate が起動時に届かない
    // 場合でも、参加済みの登録ギルドから退出できるように）。
    for (const guild of client.guilds.cache.values()) {
      void leaveIfBlocked(guild);
    }
    const timer = setInterval(() => {
      for (const guild of client.guilds.cache.values()) {
        void leaveIfBlocked(guild);
      }
    }, BLOCKED_GUILD_SCAN_MS);
    // プロセス終了を妨げない。
    if (typeof timer.unref === "function") timer.unref();
  });
}
