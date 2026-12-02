// ==========================================
// 🎬 裏方（backstage）の起動
// ==========================================
// 🎬 メインボットの裏方: イベント自動処理専用の Bot。
// 入室時の welcome と自動ロール、退室時の goodbye、メッセージ報酬、
// スティッキー再投稿、VC 自動生成、入退室・VC・メッセージの監査
// ログを担う。スラッシュコマンドは持たず、登録もしない。
// 設定は表側（星燈）のコマンドが DB へ書いたものを読んで動く。
// 特権 intent（GUILD_MEMBERS / MESSAGE_CONTENT）はこの Bot が持つ。

import { Client, Events, GatewayIntentBits, Routes } from "discord.js";
import type { Config } from "../config.js";
import { openDatabase } from "../db/index.js";
import { HealthMonitor } from "../health.js";
import { logger, setLogService } from "../logger.js";
import { PresenceCycle } from "../presence.js";
import { registerBackstageEvents } from "../seitou/events.js";
import { StarSettings } from "../seitou/settings.js";
import { SeitouState } from "../seitou/state.js";
import type { SeitouDeps } from "../seitou/deps.js";

// 🎬 裏方を起動する。トークンは呼び出し側で確認済みの前提。
export async function startBackstageBot(config: Config): Promise<Client> {
  setLogService("backstage");
  const store = openDatabase({ path: config.dbPath });
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      // 📌 特権 intent 2種: メンバー参加・自動ロール用と、
      // メッセージ報酬に必要な本文アクセス（表側からは外した）。
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });
  const deps: SeitouDeps = {
    store,
    settings: new StarSettings(store),
    state: new SeitouState(),
    client,
    llamaBaseUrl: config.llamaBaseUrl,
  };
  registerBackstageEvents(deps);

  // 🎮 プレゼンス・サイクル（DESIGN §3.2。表側と同じ共有モジュール）
  const presence = new PresenceCycle({
    displayName: config.bots.backstage.displayName,
    watching: config.bots.backstage.watching,
    send: (activity) => {
      client.user?.setActivity(activity.name, { type: activity.type });
    },
  });
  client.on(Events.ShardReady, () => presence.markReady());
  client.on(Events.ShardResume, () => presence.markResumed());
  client.on(Events.ShardDisconnect, () => presence.markDisconnected());

  // 🩺 DB ヘルス監視: 障害表示の自動トリガー（DESIGN §6-7）
  const health = new HealthMonitor({
    botId: "backstage",
    ping: () => store.ping(),
    presence,
  });
  health.start();

  client.once(Events.ClientReady, (readyClient) => {
    logger.info("bot_ready", { bot_id: "backstage", user: readyClient.user.tag });
    // 💬 裏方はコマンドを持たない。過去に誤って登録されていた場合に
    // 備え、空で登録し直して確実に消しておく。
    void (async () => {
      try {
        await readyClient.rest.put(Routes.applicationCommands(readyClient.application.id), {
          body: [],
        });
        logger.info("application_commands_synced", { bot_id: "backstage", count: 0 });
      } catch (error) {
        logger.error("command_registration_failed", {
          bot_id: "backstage",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  });

  await client.login(config.bots.backstage.token ?? undefined);
  return client;
}
