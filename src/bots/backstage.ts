// ==========================================
// 裏方（backstage）の起動
// ==========================================
// メインボットの裏方: イベント自動処理と、その設定コマンドを
// 担う Bot。入室時の welcome と自動ロール、退室時の goodbye、
// メッセージ報酬、スティッキー再投稿、VC 自動生成、入退室・VC・
// メッセージの監査ログを担う。
// 設定コマンド（welcome / goodbye / autorole / blacklist / logs /
// sticky / game-config / vc-auto）は 2026-12-05 のユーザー指示で
// 星燈（表側）からこの Bot へ移植した。
// 特権 intent（GUILD_MEMBERS / MESSAGE_CONTENT）はこの Bot が持つ。

import { Client, Events, GatewayIntentBits, Partials, Routes } from "discord.js";
import type { Config } from "../config.js";
import { openDatabase } from "../db/index.js";
import { HealthMonitor } from "../health.js";
import { logger, setLogService } from "../logger.js";
import { PresenceCycle } from "../presence.js";
import { BACKSTAGE_COMMANDS } from "../seitou/commands.js";
import { registerBackstageEvents } from "../seitou/events.js";
import { StarSettings } from "../seitou/settings.js";
import { SeitouState } from "../seitou/state.js";
import type { SeitouDeps } from "../seitou/deps.js";
import { installBlockedGuildGuard } from "../trust-guard.js";

// 裏方を起動する。トークンは呼び出し側で確認済みの前提。
export async function startBackstageBot(config: Config): Promise<Client> {
  setLogService("backstage");
  const store = openDatabase({ path: config.dbPath });
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      // 特権 intent 2種: メンバー参加・自動ロール用と、
      // メッセージ報酬に必要な本文アクセス（表側からは外した）。
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
      // 招待リンク追跡用: InviteCreate / InviteDelete イベントと
      // 招待一覧の取得に必要（招待の参加検知は影縫の担当）。
      GatewayIntentBits.GuildInvites,
    ],
    // Bot の内部キャッシュに無いメッセージの削除・編集でも
    // イベントを受け取るために必要。これが無いと、再起動前の
    // 投稿やキャッシュから押し出された投稿の削除は、ログ自体が
    // 出ない（本文以前の問題になる）。
    partials: [Partials.Message],
  });
  const deps: SeitouDeps = {
    store,
    settings: new StarSettings(store),
    state: new SeitouState(),
    client,
    llamaBaseUrl: config.llamaBaseUrl,
    ownerUserId: config.ownerUserId,
    premiumGuildIds: config.premiumGuildIds,
    opsWebhookUrl: config.opsWebhookUrl,
  };
  registerBackstageEvents(deps);
  installBlockedGuildGuard({ client, store, botId: "backstage" });

  // プレゼンス・サイクル（DESIGN §3.2。表側と同じ共有モジュール）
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

  // DB ヘルス監視: 障害表示の自動トリガー（DESIGN §6-7）
  const health = new HealthMonitor({
    botId: "backstage",
    ping: () => store.ping(),
    presence,
  });
  health.start();

  client.once(Events.ClientReady, (readyClient) => {
    logger.info("bot_ready", { bot_id: "backstage", user: readyClient.user.tag });
    // 裏方へ移植した設定コマンドを登録する（星燈と同じ運用）。
    void (async () => {
      try {
        await readyClient.rest.put(Routes.applicationCommands(readyClient.application.id), {
          body: BACKSTAGE_COMMANDS,
        });
        logger.info("application_commands_synced", {
          bot_id: "backstage",
          count: BACKSTAGE_COMMANDS.length,
        });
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
