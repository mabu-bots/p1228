// ==========================================
// インタラクション応答の定型
// ==========================================
// 旧実装の応答は全て ephemeral（flags 64）。その方針をそのまま
// 引き継ぎ、応答は実行した本人にだけ見せる。
// 公開版（public）では、通常応答に限りギルド指紋を末尾へ付ける
// （fingerprint: true を渡した応答だけ。エラー応答等は対象外）。
import { MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { isPublic } from "../edition.js";
import { withFingerprint } from "./fingerprint.js";

// 公開版なら本文末尾にギルド指紋を付ける（private ではそのまま）。
export function applyFingerprint(content: string, guildId: string | null | undefined): string {
  if (!guildId || !isPublic()) return content;
  return withFingerprint(content, guildId);
}

// ephemeral で即時応答する。
// options.fingerprint が true で公開版のときだけ指紋を付ける。
export async function replyEphemeral(
  interaction: ChatInputCommandInteraction,
  content: string,
  options?: { fingerprint?: boolean },
): Promise<void> {
  const text = options?.fingerprint ? applyFingerprint(content, interaction.guildId) : content;
  await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
}
