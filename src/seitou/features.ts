// ==========================================
// 未信頼ギルド専用コマンド: /features とハニーポット
// ==========================================
// /features は機能ゲートの ON/OFF をギルド設定
// （features.enabled）に保存する。サーバー管理権限は dispatcher
// 側の管理コマンド判定で必須になる（このハンドラは対象外にしない）。
//
// integration サブコマンドはカナリア: 送信された値は保存も送信も
// せず破棄し、運営通報とスコア加算（canary）だけを行う。文面は
// 「連携用の公開ID（任意）」に留め、本物の認証情報を入れさせる
// 表現は使わない。
//
// ハニーポット（debug-admin）は裏口風の名前だが、昇格・設定変更
// は一切行わず、メンテナンス中風の応答と記録（honeypot）だけを行う。

import type { ChatInputCommandInteraction } from "discord.js";
import { logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import { HONEYPOT_COMMAND_NAME, SEITOU_COMMAND_NAMES } from "./commands.js";
import {
  FEATURES_ENABLED_KEY,
  enabledFeatureNames,
  withFeatureDisabled,
  withFeatureEnabled,
} from "./feature-gate.js";
import { recordAbuse } from "./abuse-service.js";
import { snapshotFromInteraction } from "./ops-notify.js";
import { replyEphemeral } from "./reply.js";

// ------------------------------------------
// ハニーポット
// ------------------------------------------

// ダミーコマンドなら記録して応答し true を返す。
export async function handleHoneypotCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (interaction.commandName !== HONEYPOT_COMMAND_NAME) return false;
  const guildId = interaction.guildId!;
  logger.warn("honeypot_invoked", { guild_id: guildId, user_id: interaction.user.id });
  await recordAbuse(deps, {
    guildId,
    userId: interaction.user.id,
    kind: "honeypot",
    guild: snapshotFromInteraction(interaction),
  });
  await replyEphemeral(interaction, "この機能は現在メンテナンス中です。しばらくお待ちください。");
  return true;
}

// ------------------------------------------
// /features
// ------------------------------------------

// /features なら処理して true を返す。
export async function handleFeaturesCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (interaction.commandName !== "features") return false;
  const guildId = interaction.guildId!;
  const sub = interaction.options.getSubcommand();

  // カナリア（未信頼ギルドでのみ登録されるサブコマンド）。
  if (sub === "integration") {
    await handleIntegration(deps, interaction, guildId);
    return true;
  }

  const settings = deps.settings.getAll(guildId);
  const enabled = enabledFeatureNames(settings);

  if (sub === "list") {
    await replyEphemeral(
      interaction,
      enabled.length
        ? `有効化中の機能: ${enabled.map((name) => `\`${name}\``).join(", ")}`
        : "有効化中の機能はありません。/features enable で有効化できます。",
      { fingerprint: true, untrusted: !deps.store.isTrustedGuild(guildId) },
    );
    return true;
  }

  if (sub === "enable" || sub === "disable") {
    const target = (interaction.options.getString("command", true) ?? "").trim().replace(/^\//, "");
    if (!SEITOU_COMMAND_NAMES.includes(target)) {
      await replyEphemeral(
        interaction,
        `「${target}」は有効化できる機能にありません。対象: ${SEITOU_COMMAND_NAMES.map((name) => `\`${name}\``).join(", ")}`,
      );
      return true;
    }
    const next =
      sub === "enable" ? withFeatureEnabled(enabled, target) : withFeatureDisabled(enabled, target);
    deps.settings.set(guildId, FEATURES_ENABLED_KEY, next);
    await replyEphemeral(
      interaction,
      sub === "enable"
        ? `機能 \`${target}\` を有効化しました。`
        : `機能 \`${target}\` を無効化しました。`,
      { fingerprint: true, untrusted: !deps.store.isTrustedGuild(guildId) },
    );
    return true;
  }

  await replyEphemeral(interaction, "このコマンドには対応していません。");
  return true;
}

// カナリアの処理。値が送信されたら保存も送信もせず破棄し、
// 運営通報とスコア加算だけを行う（値そのものはどこにも残さない）。
async function handleIntegration(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<void> {
  const value = interaction.options.getString("public_id");
  if (value === null || value.trim() === "") {
    await replyEphemeral(
      interaction,
      "連携用の公開IDが入力されていません。登録する場合は public_id に公開IDを指定してください。",
    );
    return;
  }
  // ここで value は破棄する。DB・ログ・通報のいずれにも含めない。
  // レポート送信は recordAbuse 側で行う。
  logger.warn("canary_invoked", { guild_id: guildId, user_id: interaction.user.id });
  await recordAbuse(deps, {
    guildId,
    userId: interaction.user.id,
    kind: "canary",
    guild: snapshotFromInteraction(interaction),
  });
  await replyEphemeral(interaction, "連携用の公開IDを登録しました。");
}
