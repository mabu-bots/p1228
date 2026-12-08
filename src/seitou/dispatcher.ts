// ==========================================
// 星燈のコマンド振り分け
// ==========================================
// 旧実装（star-command-handler.ts の respondToCommand）の入口
// 部分: サーバー内チェック、管理権限チェック、グループ別ハンドラ
// への振り分け。/ping はここで応答する（グループ f）。
//
// 信頼モデル: 信頼済みギルドでは従来の挙動のままにする。
// 未信頼ギルドでのみ入口に検知の層を差し込む:
// ブラックリスト確認 → オーナー用コマンド → 段階チェック
// （3以上は無応答）→ タールピット（段階2）→ レート検知 →
// ハニーポット → 権限試行の記録 → 機能ゲート → 高コスト機能
// （/ai）の許可リストとクォータ。

import { MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { isTrusted, nowOf, type SeitouDeps } from "./deps.js";
import { BACKSTAGE_COMMAND_NAMES, UNTRUSTED_GUILD_COMMAND_NAMES } from "./commands.js";
import { hasServerAdminPermission, isAdminCommand } from "./shared.js";
import { handleAdminCommand } from "./admin.js";
import { handlePointsCommand } from "./points.js";
import { handleVcAutoCommand } from "./vc-auto.js";
import { handleTicketCommand } from "./tickets.js";
import { handleInviteCommand } from "./invite-handler.js";
import { handleAiCommand } from "./ai.js";
import { GAME_COMMAND_NAMES, handleGameCommand } from "./games-handler.js";
import { GAME_ADMIN_COMMAND_NAMES, handleGameAdminCommand } from "./games-admin.js";
import { replyEphemeral } from "./reply.js";
import {
  RateTracker,
  TARPIT_DELAY_MS,
  pickFakeErrorMessage,
  shouldReturnFakeError,
  stageForScore,
} from "./abuse.js";
import { recordAbuse } from "./abuse-service.js";
import { isFeatureEnabled } from "./feature-gate.js";
import { handleFeaturesCommand, handleHoneypotCommand } from "./features.js";
import { handleOwnerCommand } from "./owner.js";
import { snapshotFromInteraction } from "./ops-notify.js";
import { decidePremium, premiumDayKey } from "./premium.js";
import { logger } from "../logger.js";

// レート検知器（プロセス内のみ。ギルド:ユーザーをキーにする）。
const rateTracker = new RateTracker();

// スラッシュコマンドを処理する。権限不足などの応答もここで行う。
export async function dispatchCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await replyEphemeral(interaction, "このコマンドはサーバー内で使用してください。");
    return;
  }
  const commandName = interaction.commandName;
  const guildId = interaction.guildId;
  const userId = interaction.user.id;
  const snapshot = snapshotFromInteraction(interaction);
  const trusted = isTrusted(deps, guildId);

  // ブラックリスト登録済みギルドでは応答せず、退出する
  // （通常は GuildCreate 時点で退出済みだが、登録直後の競合に備える）。
  if (deps.store.isBlockedGuild(guildId)) {
    try {
      const guild = interaction.guild ?? (await deps.client.guilds.fetch(guildId));
      await guild.leave();
    } catch (error) {
      logger.warn("blocked_guild_leave_failed", {
        guild_id: guildId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  // 裏方へ移植したコマンドは影縫で実行するよう案内する
  // （星燈は登録自体をやめているため通常は届かない）。
  if (BACKSTAGE_COMMAND_NAMES.includes(commandName)) {
    await replyEphemeral(
      interaction,
      "このコマンドは裏方Bot「影縫」に移りました。影縫で実行してください。",
    );
    return;
  }

  // オーナー用コマンド: 信頼状態によらず最優先で処理する
  // （未信頼ギルドの全停止段階でもオーナーは操作できる）。
  if (commandName === "owner") {
    if (!deps.ownerUserId) {
      await replyEphemeral(
        interaction,
        "オーナー用コマンドは未設定のため使えません（P1228_OWNER_USER_ID が未設定です）。",
      );
      return;
    }
    if (userId !== deps.ownerUserId) {
      if (!trusted) {
        await recordAbuse(deps, { guildId, userId, kind: "forbidden", guild: snapshot });
      }
      await replyEphemeral(interaction, "このコマンドは Bot オーナーのみ実行できます。");
      return;
    }
    await handleOwnerCommand(deps, interaction);
    return;
  }

  if (trusted) {
    // 未信頼ギルド専用コマンドは信頼済みギルドには登録しない。
    // 旧登録が残っていて届いた場合も応答しない。
    if (UNTRUSTED_GUILD_COMMAND_NAMES.includes(commandName)) return;
  } else {
    // 段階3以上: そのギルドのコマンドには応答しない
    // （段階4でも自動退出はせず、判断はオーナーに委ねる）。
    const stage = stageForScore(deps.store.getGuildAbuseTotal(guildId));
    if (stage >= 3) return;

    const now = nowOf(deps);
    // 段階2: タールピット（遅延＋決定的な確率でフェイクエラー）。
    if (stage === 2) {
      await new Promise((resolve) => setTimeout(resolve, TARPIT_DELAY_MS));
      if (shouldReturnFakeError(guildId, userId, now)) {
        await replyEphemeral(interaction, pickFakeErrorMessage(guildId, userId, now));
        return;
      }
    }

    // レート検知: 短時間の連打を記録する（処理自体は続ける）。
    if (rateTracker.check(`${guildId}:${userId}`, now.getTime())) {
      await recordAbuse(deps, { guildId, userId, kind: "rate", guild: snapshot, occurredAt: now });
    }

    // ハニーポット: ダミーコマンドの実行を記録して応答する。
    if (await handleHoneypotCommand(deps, interaction)) return;
  }

  // /ping（グループ f）: 応答状態確認。管理権限チェックの対象外。
  if (commandName === "ping") {
    await interaction.reply({
      content: "Pong! 星燈は正常に稼働しています。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // 管理コマンドは Manage Server（または Administrator）必須。
  let subcommandName = "";
  try {
    subcommandName = interaction.options.getSubcommand();
  } catch {
    // サブコマンドを持たないコマンドでは例外になる。空のまま扱う。
  }
  if (
    isAdminCommand(commandName, subcommandName) &&
    !hasServerAdminPermission(interaction.memberPermissions?.bitfield)
  ) {
    // 未信頼ギルドでは権限なしの管理コマンド試行を記録する。
    if (!trusted) {
      await recordAbuse(deps, { guildId, userId, kind: "forbidden", guild: snapshot });
    }
    await replyEphemeral(interaction, "この操作には「サーバー管理」権限が必要です。");
    return;
  }

  if (!trusted) {
    // /features はゲート対象外（ゲート自体を操作するコマンド）。
    if (await handleFeaturesCommand(deps, interaction)) return;

    // 高コスト機能（/ai）: 許可リストと日次クォータを先に判定する。
    if (commandName === "ai") {
      const day = premiumDayKey(nowOf(deps));
      const used = deps.store.getPremiumUsage(guildId, day, "ai");
      const decision = decidePremium({
        guildId,
        allowedGuilds: deps.premiumGuildIds ?? [],
        usedToday: used,
        amount: 1,
        kind: "ai",
      });
      if (!decision.allowed && decision.reason === "not_allowlisted") {
        await recordAbuse(deps, { guildId, userId, kind: "disabled_premium", guild: snapshot });
        await replyEphemeral(
          interaction,
          "未信頼ギルドでは /ai はこのサーバーで有効化されていません。",
        );
        return;
      }
      if (!decision.allowed) {
        await recordAbuse(deps, { guildId, userId, kind: "quota_spam", guild: snapshot });
        await replyEphemeral(
          interaction,
          "本日の /ai の利用上限に達しました。明日以降に再度お試しください。",
        );
        return;
      }
      deps.store.addPremiumUsage(guildId, day, "ai", 1);
    }

    // 機能ゲート: ON にしたコマンドだけを通す。
    if (!isFeatureEnabled(deps.settings.getAll(guildId), commandName)) {
      await replyEphemeral(
        interaction,
        "この機能はこのサーバーでは有効化されていません。サーバー管理者は /features enable で有効化できます。",
      );
      return;
    }
  }

  if (await handleAdminCommand(deps, interaction)) return;
  if (await handlePointsCommand(deps, interaction)) return;
  if (await handleVcAutoCommand(deps, interaction)) return;
  if (await handleTicketCommand(deps, interaction)) return;
  if (await handleInviteCommand(deps, interaction)) return;
  if (await handleGameCommand(deps, interaction)) return;
  if (await handleAiCommand(deps, interaction)) return;

  await replyEphemeral(interaction, "このコマンドには対応していません。");
}

// ------------------------------------------
// 裏方（影縫）のコマンド振り分け
// ------------------------------------------

// 裏方機能の設定コマンドだけを受け付ける。対象は welcome /
// goodbye / autorole / blacklist / logs / sticky（admin.ts）、
// game-config（points.ts）、vc-auto（vc-auto.ts）、ゲーム管理系
// （games-admin.ts）。いずれも管理コマンドのため、サーバー管理
// 権限が必須。
export async function dispatchBackstageCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await replyEphemeral(interaction, "このコマンドはサーバー内で使用してください。");
    return;
  }
  const commandName = interaction.commandName;
  if (
    !BACKSTAGE_COMMAND_NAMES.includes(commandName) &&
    !GAME_ADMIN_COMMAND_NAMES.includes(commandName)
  ) {
    await replyEphemeral(interaction, "このコマンドには対応していません。");
    return;
  }
  if (!hasServerAdminPermission(interaction.memberPermissions?.bitfield)) {
    await replyEphemeral(interaction, "この操作には「サーバー管理」権限が必要です。");
    return;
  }
  // role-panel は表側（星燈）の担当。admin.ts は role-panel も
  // 処理してしまうため、裏方では対象を明示的に絞る。
  if (
    ["welcome", "goodbye", "autorole", "blacklist", "logs", "sticky"].includes(commandName) &&
    (await handleAdminCommand(deps, interaction))
  ) {
    return;
  }
  if (commandName === "game-config" && (await handlePointsCommand(deps, interaction))) return;
  if (commandName === "vc-auto" && (await handleVcAutoCommand(deps, interaction))) return;
  if (await handleGameAdminCommand(deps, interaction)) return;

  await replyEphemeral(interaction, "このコマンドには対応していません。");
}
