// ==========================================
// 月結（tsuyu）の起動
// ==========================================
// 公式サイト（Yanagi）連携の通知専用 Bot。新規の参加申請・
// お問い合わせを運営チャンネルへ通知するだけで、スラッシュ
// コマンドもイベント自動処理も持たない。特権 intent は不要。
// サイト連携の設定（API URL / シークレット / 通知先チャンネル）
// が揃っていない場合は、ポーラーを無効にして起動だけする。

import { Client, EmbedBuilder, Events, GatewayIntentBits, Routes } from "discord.js";
import type { Config } from "../config.js";
import { openDatabase } from "../db/index.js";
import { HealthMonitor } from "../health.js";
import { logger, setLogService } from "../logger.js";
import { PresenceCycle } from "../presence.js";
import {
  SiteNotifyPoller,
  fetchSiteNotifyPage,
  formatSiteNotification,
  type SiteNotifyDeps,
} from "../tsuyu/site-notify.js";
import { installBlockedGuildGuard } from "../trust-guard.js";

// 月結を起動する。トークンは呼び出し側で確認済みの前提。
export async function startTsuyuBot(config: Config): Promise<Client> {
  setLogService("tsuyu");
  const store = openDatabase({ path: config.dbPath });
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
  });
  installBlockedGuildGuard({ client, store, botId: "tsuyu" });

  // プレゼンス・サイクル（DESIGN §3.2。共有モジュール）
  const presence = new PresenceCycle({
    displayName: config.bots.tsuyu.displayName,
    watching: config.bots.tsuyu.watching,
    send: (activity) => {
      client.user?.setActivity(activity.name, { type: activity.type });
    },
  });
  client.on(Events.ShardReady, () => presence.markReady());
  client.on(Events.ShardResume, () => presence.markResumed());
  client.on(Events.ShardDisconnect, () => presence.markDisconnected());

  // DB ヘルス監視: 障害表示の自動トリガー（DESIGN §6-7）
  const health = new HealthMonitor({
    botId: "tsuyu",
    ping: () => store.ping(),
    presence,
  });
  health.start();

  client.once(Events.ClientReady, (readyClient) => {
    logger.info("bot_ready", { bot_id: "tsuyu", user: readyClient.user.tag });
    // 月結はコマンドを持たない。裏方と同様、空で登録し直して
    // 誤登録が残らないようにする。
    void (async () => {
      try {
        await readyClient.rest.put(Routes.applicationCommands(readyClient.application.id), {
          body: [],
        });
        logger.info("application_commands_synced", { bot_id: "tsuyu", count: 0 });
      } catch (error) {
        logger.error("command_registration_failed", {
          bot_id: "tsuyu",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    // サイト連携ポーラー（設定が揃ったときだけ有効）
    const { siteApiBaseUrl, siteApiSecret, siteNotifyChannelId } = config;
    if (siteApiBaseUrl === null || siteApiSecret === null || siteNotifyChannelId === null) {
      logger.info("site_integration_disabled", {
        bot_id: "tsuyu",
        reason:
          "YANAGI_API_BASE_URL / YANAGI_INTEGRATION_SECRET / P1228_TSUYU_NOTIFY_CHANNEL_ID のいずれかが未設定",
      });
      return;
    }
    const deps: SiteNotifyDeps = {
      fetchPage: (kind, after) => fetchSiteNotifyPage(siteApiBaseUrl, siteApiSecret, kind, after),
      getCursor: (kind) => store.getSiteNotifyCursor(kind),
      setCursor: (kind, lastId) => store.setSiteNotifyCursor(kind, lastId),
      notify: async (kind, item) => {
        const channel = await readyClient.channels.fetch(siteNotifyChannelId);
        if (channel === null || !channel.isTextBased() || !("send" in channel)) {
          throw new Error(`通知先チャンネルへ送信できません: ${siteNotifyChannelId}`);
        }
        const message = formatSiteNotification(kind, item);
        const embed = new EmbedBuilder()
          .setTitle(message.title)
          .addFields(message.fields.map((f) => ({ ...f, inline: true })));
        await channel.send({ embeds: [embed] });
      },
    };
    const poller = new SiteNotifyPoller(deps, config.sitePollSeconds);
    poller.start();
    logger.info("site_integration_enabled", {
      bot_id: "tsuyu",
      channel_id: siteNotifyChannelId,
      poll_seconds: config.sitePollSeconds,
    });
  });

  await client.login(config.bots.tsuyu.token ?? undefined);
  return client;
}
