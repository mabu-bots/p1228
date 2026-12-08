// ==========================================
// 招待の通知・表示用 Embed の組み立て
// ==========================================
// 参加・退出の通知と、実績・ランキング表示の Embed を作る。
// メンションは Embed 内の <@ID> 記法で出す（Embed 内メンションは
// 通知を発火しないため、既定の allowedMentions 抑制と両立する）。
// 移植元 invite-tracker-bot の embeds.ts から移した。

import { EmbedBuilder } from "discord.js";
import type { InviteJoinRecord, InviteLinkRecord } from "../db/invites.js";
import type { InviteStats, RankingEntry } from "./invite.js";

// Unix 秒への変換（Discord の相対時刻記法 <t:...> 用）。
function unixSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}

// 招待リンクの URL。
export function inviteUrl(code: string): string {
  return `https://discord.gg/${code}`;
}

// 招待リンク作成の通知。誰が・どのリンクを・どこ宛てに作ったか。
export function inviteCreatedEmbed(args: {
  userId: string;
  // 専用リンク生成で Bot が代行生成したリンクなら true
  viaBot: boolean;
  code: string;
  channelId: string | null;
  at: number;
}): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🔗 招待リンクが作成されました")
    .addFields(
      {
        name: "作成者",
        value: args.viaBot ? `<@${args.userId}>（/invite create で生成）` : `<@${args.userId}>`,
        inline: true,
      },
      {
        name: "招待リンク",
        value: `[${args.code}](${inviteUrl(args.code)})`,
        inline: true,
      },
      {
        name: "招待先",
        value: args.channelId ? `<#${args.channelId}>` : "不明",
        inline: true,
      },
    )
    .setTimestamp(new Date(args.at));
}

// 参加通知。誰が・誰の招待で・どのリンクから来たかを知らせる。
export function joinEmbed(args: {
  memberId: string;
  inviterId: string | null;
  code: string | null;
  stats: InviteStats | null;
  at: number;
}): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle("📥 メンバーが参加しました")
    .addFields(
      { name: "メンバー", value: `<@${args.memberId}>`, inline: true },
      {
        name: "招待者",
        value: args.inviterId ? `<@${args.inviterId}>` : "不明",
        inline: true,
      },
      {
        name: "招待リンク",
        value: args.code
          ? `[${args.code}](${inviteUrl(args.code)})`
          : "不明（判定できませんでした）",
        inline: true,
      },
    )
    .setTimestamp(new Date(args.at));
  if (args.inviterId && args.stats) {
    embed.addFields({
      name: "招待者の実績",
      value: `累計 ${args.stats.total} 人 / 在籍中 ${args.stats.active} 人 / 退出 ${args.stats.left} 人`,
    });
  }
  return embed;
}

// 退出通知。誰の招待で来たメンバーかもあわせて知らせる。
export function leaveEmbed(args: {
  memberId: string;
  inviterId: string | null;
  joinedAt: number | null;
  at: number;
}): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle("📤 メンバーが退出しました")
    .addFields(
      { name: "メンバー", value: `<@${args.memberId}>`, inline: true },
      {
        name: "招待者",
        value: args.inviterId ? `<@${args.inviterId}>` : "不明",
        inline: true,
      },
    )
    .setTimestamp(new Date(args.at));
  if (args.joinedAt !== null) {
    embed.addFields({
      name: "参加した日時",
      value: `<t:${unixSeconds(args.joinedAt)}:F>（<t:${unixSeconds(args.joinedAt)}:R>）`,
    });
  }
  return embed;
}

// 個人の招待実績と、自分の招待リンクの表示。
export function statsEmbed(args: {
  userId: string;
  stats: InviteStats;
  link: InviteLinkRecord | null;
}): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("📊 招待の実績")
    .addFields(
      { name: "メンバー", value: `<@${args.userId}>`, inline: true },
      { name: "累計", value: `${args.stats.total} 人`, inline: true },
      { name: "在籍中", value: `${args.stats.active} 人`, inline: true },
      { name: "退出", value: `${args.stats.left} 人`, inline: true },
    );
  if (args.link) {
    embed.addFields({
      name: "専用招待リンク",
      value: `[${args.link.code}](${inviteUrl(args.link.code)})`,
    });
  }
  return embed;
}

// 招待ランキングの表示。
export function rankingEmbed(entries: readonly RankingEntry[]): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(0xfee75c).setTitle("🏆 招待ランキング");
  if (entries.length === 0) {
    embed.setDescription("まだ招待の記録がありません。");
    return embed;
  }
  const lines = entries.map(
    (entry, i) =>
      `${i + 1}. <@${entry.userId}> — 在籍中 ${entry.active} 人（累計 ${entry.total} 人 / 退出 ${entry.left} 人）`,
  );
  embed.setDescription(lines.join("\n"));
  return embed;
}

// 最近の招待経由参加の一覧（管理者向け）。
export function recentEmbed(joins: readonly InviteJoinRecord[]): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(0x5865f2).setTitle("🕘 最近の参加記録");
  if (joins.length === 0) {
    embed.setDescription("まだ参加の記録がありません。");
    return embed;
  }
  const lines = joins.map((join) => {
    const inviter = join.inviterId ? `<@${join.inviterId}>` : "不明";
    const code = join.code ?? "不明";
    const left = join.leftAt !== null ? "（退出済み）" : "";
    return `<t:${unixSeconds(join.joinedAt)}:R> <@${join.memberId}> ← ${inviter}（${code}）${left}`;
  });
  embed.setDescription(lines.join("\n"));
  return embed;
}
