// ==========================================
// インタラクション応答の定型
// ==========================================
// 旧実装の応答は全て ephemeral（flags 64）。その方針をそのまま
// 引き継ぎ、応答は実行した本人にだけ見せる。
// 未信頼ギルドでは、通常応答に限りギルド指紋を末尾へ付ける
// （fingerprint: true と untrusted: true を渡した応答だけ。
// エラー応答等は対象外）。信頼済みギルドには付けない。
import { MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { withFingerprint } from "./fingerprint.js";

// 未信頼ギルドなら本文末尾にギルド指紋を付ける。
export function applyFingerprint(
  content: string,
  guildId: string | null | undefined,
  untrusted = false,
): string {
  if (!guildId || !untrusted) return content;
  return withFingerprint(content, guildId);
}

// ephemeral で即時応答する。
// options.fingerprint と options.untrusted が共に true のときだけ
// 指紋を付ける。
export async function replyEphemeral(
  interaction: ChatInputCommandInteraction,
  content: string,
  options?: { fingerprint?: boolean; untrusted?: boolean },
): Promise<void> {
  const text =
    options?.fingerprint && options?.untrusted
      ? applyFingerprint(content, interaction.guildId, true)
      : content;
  await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
}
