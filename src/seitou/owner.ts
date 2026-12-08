// ==========================================
// オーナー用コマンド（/owner）
// ==========================================
// 信頼リストの追加・削除、ギルドのブラックリスト登録・解除、
// 未信頼ギルドの一覧とスコア確認を行う。実行できるのは
// P1228_OWNER_USER_ID で指定した Bot オーナーだけであり、
// 判定は dispatcher が入口で行う（ここは実行前提）。
// 置き場所は星燈: 信頼モデルは星燈の機能ゲートと濫用検知が
// 中心であり、オーナーはどのギルドからでも（夜凪を含む）
// 全ギルドを横断して操作する必要があるため、ギルド管理者向け
// 設定を担う影縫ではなく表側に置く。

import { Routes, type ChatInputCommandInteraction } from "discord.js";
import { logger } from "../logger.js";
import { isDefaultTrustedGuild } from "../trust.js";
import type { SeitouDeps } from "./deps.js";
import { stageForScore, stageLabel } from "./abuse.js";
import { buildUntrustedGuildCommands } from "./commands.js";
import { replyEphemeral } from "./reply.js";
import { errorMessage } from "./shared.js";

// ギルド ID らしい文字列かどうか（雪片 ID は数字のみ）。
function isGuildIdLike(value: string): boolean {
  return /^[0-9]{5,32}$/.test(value);
}

// 対象ギルドの未信頼専用コマンド登録を現在の信頼状態へ合わせる。
// 星燈のクライアントからしか呼べないため、失敗は記録のみとする。
export async function syncGuildTrustCommands(deps: SeitouDeps, guildId: string): Promise<void> {
  const applicationId = deps.client.application?.id;
  if (!applicationId) return;
  try {
    const body = deps.store.isTrustedGuild(guildId) ? [] : buildUntrustedGuildCommands();
    await deps.client.rest.put(Routes.applicationGuildCommands(applicationId, guildId), { body });
    logger.info("guild_trust_commands_synced", {
      guild_id: guildId,
      trusted: deps.store.isTrustedGuild(guildId),
      count: body.length,
    });
  } catch (error) {
    logger.error("guild_trust_commands_sync_failed", {
      guild_id: guildId,
      error: errorMessage(error),
    });
  }
}

// /owner なら処理して true を返す（実行者はオーナー確認済みの前提）。
export async function handleOwnerCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (interaction.commandName !== "owner") return false;
  const actor = interaction.user.id;
  const sub = interaction.options.getSubcommand();

  if (sub === "untrusted-list") {
    await replyEphemeral(interaction, buildUntrustedList(deps));
    return true;
  }

  const guildId = (interaction.options.getString("guild_id", true) ?? "").trim();
  if (!isGuildIdLike(guildId)) {
    await replyEphemeral(interaction, `ギルドIDの形式が正しくありません: ${guildId}`);
    return true;
  }

  if (sub === "scores") {
    await replyEphemeral(interaction, buildScoresReport(deps, guildId));
    return true;
  }

  if (sub === "trust-add") {
    if (deps.store.isBlockedGuild(guildId)) {
      await replyEphemeral(
        interaction,
        `ギルド ${guildId} はブラックリスト登録中です。先に /owner blacklist-remove で解除してください。`,
      );
      return true;
    }
    const added = deps.store.addTrustedGuild(guildId, actor);
    await syncGuildTrustCommands(deps, guildId);
    await replyEphemeral(
      interaction,
      added
        ? `ギルド ${guildId} を信頼リストへ追加しました。`
        : `ギルド ${guildId} は既に信頼済みです。`,
    );
    return true;
  }

  if (sub === "trust-remove") {
    if (isDefaultTrustedGuild(guildId)) {
      await replyEphemeral(
        interaction,
        `ギルド ${guildId} は既定の信頼済みギルドのため、信頼リストから外せません。`,
      );
      return true;
    }
    const removed = deps.store.removeTrustedGuild(guildId);
    await syncGuildTrustCommands(deps, guildId);
    await replyEphemeral(
      interaction,
      removed
        ? `ギルド ${guildId} を信頼リストから外しました。今後は未信頼（監視下）として扱います。`
        : `ギルド ${guildId} は信頼リストにありません。`,
    );
    return true;
  }

  if (sub === "blacklist-add") {
    if (isDefaultTrustedGuild(guildId)) {
      await replyEphemeral(
        interaction,
        `ギルド ${guildId} は既定の信頼済みギルドのため、ブラックリストへ登録できません。`,
      );
      return true;
    }
    const reason = interaction.options.getString("reason") ?? "";
    deps.store.blockGuild(guildId, reason, actor);
    // 星燈は即時に退出する。他の Bot は各プロセスのブラックリスト
    // 監視（trust-guard）が検知して退出する。
    let left = false;
    try {
      const guild = await deps.client.guilds.fetch(guildId);
      await guild.leave();
      left = true;
    } catch {
      // そのギルドに星燈がいない場合は退出不要。
    }
    await replyEphemeral(
      interaction,
      `ギルド ${guildId} をブラックリストへ登録しました。${left ? "星燈は退出しました。" : ""}再追加されても各 Bot は即時に退出します。`,
    );
    return true;
  }

  if (sub === "blacklist-remove") {
    const removed = deps.store.unblockGuild(guildId);
    await replyEphemeral(
      interaction,
      removed
        ? `ギルド ${guildId} をブラックリストから解除しました。`
        : `ギルド ${guildId} はブラックリストにありません。`,
    );
    return true;
  }

  await replyEphemeral(interaction, "このコマンドには対応していません。");
  return true;
}

// 未信頼ギルドの一覧（名前・合計スコア・段階つき）。
function buildUntrustedList(deps: SeitouDeps): string {
  const totals = new Map(
    deps.store.listGuildAbuseTotals().map((entry) => [entry.guild_id, entry] as const),
  );
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const guild of deps.store.listGuilds()) {
    if (deps.store.isTrustedGuild(guild.guild_id) || deps.store.isBlockedGuild(guild.guild_id)) {
      continue;
    }
    seen.add(guild.guild_id);
    const total = totals.get(guild.guild_id)?.total ?? 0;
    lines.push(
      `- ${guild.name || "（名称不明）"}（${guild.guild_id}）: スコア ${total} / 段階 ${stageForScore(total)}（${stageLabel(stageForScore(total))}）`,
    );
  }
  // ギルド名が未記録でもスコアのあるギルドは判断材料として出す。
  for (const [guildId, entry] of totals) {
    if (
      seen.has(guildId) ||
      deps.store.isTrustedGuild(guildId) ||
      deps.store.isBlockedGuild(guildId)
    ) {
      continue;
    }
    lines.push(
      `- （名称不明）（${guildId}）: スコア ${entry.total} / 段階 ${stageForScore(entry.total)}（${stageLabel(stageForScore(entry.total))}）`,
    );
  }
  if (lines.length === 0) return "未信頼ギルドはありません。";
  return ["未信頼ギルド一覧:", ...lines.slice(0, 30)].join("\n").slice(0, 1900);
}

// 指定ギルドのスコア詳細（合計・段階・ユーザー別内訳）。
function buildScoresReport(deps: SeitouDeps, guildId: string): string {
  const total = deps.store.getGuildAbuseTotal(guildId);
  const stage = stageForScore(total);
  const status = deps.store.isBlockedGuild(guildId)
    ? "ブラックリスト登録済み"
    : deps.store.isTrustedGuild(guildId)
      ? "信頼済み"
      : "未信頼（監視下）";
  const lines = [
    `ギルド ${guildId} の状態: ${status}`,
    `合計スコア: ${total} / 段階: ${stage}（${stageLabel(stage)}）`,
  ];
  const entries = deps.store.listGuildAbuseScores(guildId).slice(0, 20);
  if (entries.length === 0) {
    lines.push("ユーザー別のスコア記録はありません。");
  } else {
    lines.push("ユーザー別スコア:");
    for (const entry of entries) {
      lines.push(`- <@${entry.user_id}>（${entry.user_id}）: ${entry.score}`);
    }
  }
  return lines.join("\n").slice(0, 1900);
}
