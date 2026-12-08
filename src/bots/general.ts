// ==========================================
// 星燈（general）の起動
// ==========================================
// discord.js で直接 Discord へ接続する（旧構成の Gateway 集約は
// 廃止）。起動時にコマンド定義をまとめて登録し、イベント処理は
// seitou/events.ts へ委ねる。

import { Client, Events, GatewayIntentBits, Routes } from "discord.js";
import { logger, setLogService } from "../logger.js";
import { openDatabase } from "../db/index.js";
import type { Config } from "../config.js";
import { HealthMonitor } from "../health.js";
import { PresenceCycle } from "../presence.js";
import { StarSettings } from "../seitou/settings.js";
import { SeitouState } from "../seitou/state.js";
import { handleGeneralGuildCreate, registerSeitouEvents } from "../seitou/events.js";
import { buildSeitouCommands } from "../seitou/commands.js";
import type { SeitouDeps } from "../seitou/deps.js";
import { installBlockedGuildGuard } from "../trust-guard.js";
import { errorMessage } from "../seitou/shared.js";

// 星燈を起動する。トークンは呼び出し側で確認済みの前提。
export async function startGeneralBot(config: Config): Promise<Client> {
  setLogService("general");
  const store = openDatabase({ path: config.dbPath });
  const client = new Client({
    intents: [
      // 表側はインタラクションだけを受けるため GUILDS のみ。
      // 特権 intent（GUILD_MEMBERS / MESSAGE_CONTENT）とイベント
      // 自動処理は裏方 Bot へ分離した（DESIGN §7 の分割記録）。
      GatewayIntentBits.Guilds,
    ],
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
  registerSeitouEvents(deps);
  installBlockedGuildGuard({ client, store, botId: "general" });

  // プレゼンス・サイクル（DESIGN §3.2）: 接続イベントへ起点の
  // 扱いを対応づける（READY=数え直し / RESUMED=保持 / 切断=破棄）。
  const presence = new PresenceCycle({
    displayName: config.bots.general.displayName,
    watching: config.bots.general.watching,
    send: (activity) => {
      client.user?.setActivity(activity.name, { type: activity.type });
    },
  });
  client.on(Events.ShardReady, () => presence.markReady());
  client.on(Events.ShardResume, () => presence.markResumed());
  client.on(Events.ShardDisconnect, () => presence.markDisconnected());

  // DB ヘルス監視: 障害表示の自動トリガー（DESIGN §6-7）
  const health = new HealthMonitor({
    botId: "general",
    ping: () => store.ping(),
    presence,
  });
  health.start();

  client.once(Events.ClientReady, (readyClient) => {
    logger.info("bot_ready", { bot_id: "general", user: readyClient.user.tag });
    // コマンド定義をまとめて登録する（内容が同じなら Discord 側で
    // 実質 no-op。再登録は定義変更時の反映も兼ねる）。
    // グローバル登録は従来の15件＋ /owner の16件。/features と
    // ハニーポットは未信頼ギルドにだけギルドコマンドとして
    // 登録する（events.ts の GuildCreate 処理）。
    const commands = buildSeitouCommands();
    void (async () => {
      try {
        await readyClient.rest.put(Routes.applicationCommands(readyClient.application.id), {
          body: commands,
        });
        logger.info("application_commands_synced", {
          bot_id: "general",
          count: commands.length,
        });
      } catch (error) {
        logger.error("command_registration_failed", {
          bot_id: "general",
          error: errorMessage(error),
        });
      }
    })();
    // 起動時に GuildCreate が届かない場合に備え、参加中の全ギルドへ
    // 信頼モデル処理（記録・専用コマンド登録の同期）を一度通す。
    // 参加時刻が古い既存ギルドは新規追加レポートの対象にならない。
    for (const guild of readyClient.guilds.cache.values()) {
      void handleGeneralGuildCreate(deps, guild).catch((error: unknown) => {
        logger.error("guild_trust_ready_sync_failed", {
          bot_id: "general",
          guild_id: guild.id,
          error: errorMessage(error),
        });
      });
    }
  });

  await client.login(config.bots.general.token ?? undefined);
  return client;
}
