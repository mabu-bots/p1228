// ==========================================
// ミニゲームの管理系コマンド（影縫）
// ==========================================
// /game-points /game-logs /game-stats。suzushiro の管理系3件の
// 移植で、記録は p1228 のポイント台帳に統合されている
// （db/points.ts の adjustGamePoints / listGameLedger /
// getGameStats）。権限チェックは dispatcher 側（裏方は全コマンド
// サーバー管理権限必須）で行うため、ここでは行わない。

import { EmbedBuilder, type ChatInputCommandInteraction } from "discord.js";
import type { SeitouDeps } from "./deps.js";
import { GAME_DISPLAY_NAMES, type GameName } from "./games.js";
import { expectedGameErrorMessage } from "./shared.js";
import { replyEphemeral } from "./reply.js";

export const GAME_ADMIN_COMMAND_NAMES: readonly string[] = [
  "game-points",
  "game-logs",
  "game-stats",
];

const DISPLAY_WITH_ICON: Record<string, string> = {
  dice: "🎲 サイコロ",
  coin: "🪙 コイントス",
  rps: "✊ じゃんけん",
  highlow: "🎯 HIGH & LOW",
  slots: "🎰 スロット",
  blackjack: "🃏 ブラックジャック",
  roulette: "🎯 ルーレット",
  quiz: "❓ クイズ",
  numberguess: "🔢 数字当て",
  system: "⚙️ システム",
};

function signed(points: number): string {
  return points > 0 ? `+${points}pt` : `${points}pt`;
}

export async function handleGameAdminCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  const name = interaction.commandName;
  if (!GAME_ADMIN_COMMAND_NAMES.includes(name)) return false;
  const guildId = interaction.guildId!;

  if (name === "game-points") {
    const target = interaction.options.getUser("user", true);
    const amount = interaction.options.getInteger("amount", true);
    const reason = interaction.options.getString("reason", true);
    try {
      const result = deps.store.adjustGamePoints({
        guildId,
        userId: target.id,
        eventId: interaction.id,
        amount,
        reason,
      });
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle("💰 ポイント変更")
            .addFields(
              { name: "対象ユーザー", value: `<@${target.id}>`, inline: true },
              { name: "変更前", value: `${result.before}pt`, inline: true },
              { name: "変更量", value: signed(amount), inline: true },
              { name: "変更後", value: `${result.balance}pt`, inline: true },
              { name: "理由", value: reason },
              { name: "実行者", value: `<@${interaction.user.id}>` },
            )
            .setColor(amount >= 0 ? 0x00ff00 : 0xff0000),
        ],
        flags: 64,
      });
    } catch (error) {
      const message = expectedGameErrorMessage(error);
      if (message === undefined) throw error;
      await replyEphemeral(interaction, message, {
        fingerprint: true,
        untrusted: !deps.store.isTrustedGuild(guildId),
      });
    }
    return true;
  }

  if (name === "game-logs") {
    const user = interaction.options.getUser("user");
    const game = interaction.options.getString("game");
    const entries = deps.store.listGameLedger(guildId, {
      userId: user?.id,
      game: game ?? undefined,
      limit: 20,
    });
    if (entries.length === 0) {
      await replyEphemeral(interaction, "🔎 該当するゲーム履歴はありません。", {
        fingerprint: true,
        untrusted: !deps.store.isTrustedGuild(guildId),
      });
      return true;
    }
    const lines = entries.map((entry) => {
      const label =
        entry.game === "system"
          ? `⚙️ システム（${entry.adminReason ?? ""}）`
          : (DISPLAY_WITH_ICON[entry.game ?? ""] ?? entry.game ?? "不明");
      return `\`${entry.createdAt}\` ${label} <@${entry.userId}> ${entry.outcome} ${signed(entry.delta)}`;
    });
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle("🔎 ゲーム履歴")
          .setDescription(lines.join("\n"))
          .setColor(0x5865f2),
      ],
      flags: 64,
    });
    return true;
  }

  // game-stats
  const stats = deps.store.getGameStats(guildId);
  const embed = new EmbedBuilder()
    .setTitle("📊 ゲーム統計")
    .addFields({
      name: "🌐 全体",
      value:
        `ゲーム数: **${stats.total.games}**\n` +
        `参加人数: **${stats.total.users}**\n` +
        `総ポイント変動: **${signed(stats.total.points)}**`,
    })
    .setColor(0x5865f2);
  if (stats.byGame.length > 0) {
    embed.addFields({
      name: "🎮 ゲーム別",
      value: stats.byGame
        .map(
          (stat) =>
            `**${GAME_DISPLAY_NAMES[stat.game as GameName] ?? stat.game}**\n` +
            `プレイ: ${stat.games}回 / 勝利: ${stat.wins}回 / 敗北: ${stat.losses}回 / ポイント: ${signed(stat.points)}`,
        )
        .join("\n\n"),
    });
  } else {
    embed.addFields({ name: "🎮 ゲーム別", value: "まだゲーム履歴がありません。" });
  }
  await interaction.reply({ embeds: [embed], flags: 64 });
  return true;
}
