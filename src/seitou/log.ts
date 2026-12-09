// ==========================================
// イベントログの送信
// ==========================================
// 設定キー `log.<種別>` に送信先チャンネルがあれば、そこへ
// ログを Embed で送る（2026-12-09 の利用者決定で、ログ系は
// すべて埋め込みメッセージへ統一した。招待ログの Embed 化が
// 先行例）。メッセージの削除・編集ログには、直近キャッシュ
// （message-cache.ts）にある場合だけ本文を含める
// （2026-12-07 の判断記録。DESIGN 参照）。

import { EmbedBuilder } from "discord.js";
import type { SeitouDeps } from "./deps.js";
import { getSetting, type StarSettingsMap } from "./settings.js";
import { sendChannelEmbed } from "./discord-ops.js";
import { errorMessage } from "./shared.js";
import { logger } from "../logger.js";

// ログ Embed の組み立て材料（純粋データ）。送信側で
// EmbedBuilder へ変換し、発生時刻をタイムスタンプに付ける。
export interface LogEmbedSpec {
  title: string;
  color: number;
  description?: string;
  fields?: { name: string; value: string; inline?: boolean }[];
}

// ログの色（種別の判別用）。
export const LOG_COLORS = {
  green: 5763719,
  red: 15158332,
  orange: 15105570,
  blue: 3447003,
} as const;

// 組み立て材料から Embed を作る。
export function buildLogEmbed(spec: LogEmbedSpec): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle(spec.title)
    .setColor(spec.color)
    .setTimestamp(new Date());
  if (spec.description) embed.setDescription(spec.description);
  for (const field of spec.fields ?? []) {
    embed.addFields({ name: field.name, value: field.value, inline: field.inline ?? false });
  }
  return embed;
}

// 指定チャンネルへログ Embed を送る。送信失敗は本処理を
// 止めないよう、警告ログに残すだけにする。
export async function sendEmbedToChannel(
  deps: SeitouDeps,
  channelId: string,
  spec: LogEmbedSpec,
): Promise<void> {
  try {
    await sendChannelEmbed(deps.client, channelId, buildLogEmbed(spec));
  } catch (error) {
    logger.warn("log_send_failed", { channel_id: channelId, error: errorMessage(error) });
  }
}

// 設定キーの送信先へログ Embed を送る。送信先未設定なら何もしない。
export async function sendLogEmbed(
  deps: SeitouDeps,
  settings: StarSettingsMap,
  key: string,
  spec: LogEmbedSpec,
): Promise<void> {
  const channelId = getSetting<string>(settings, `log.${key}`, "");
  if (!channelId) return;
  await sendEmbedToChannel(deps, channelId, spec);
}
