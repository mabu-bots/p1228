// ==========================================
// 運営通報（信頼判断レポート）
// ==========================================
// 未信頼ギルドで起きた検知イベントを、オーナーが「そのギルドや
// 追加者を信頼できるか」を判断できる形で運営通報先へ送る。
// 環境変数 P1228_OPS_WEBHOOK_URL があれば Webhook へ POST し、
// 未設定なら logger に残すだけにする。送信に失敗しても本処理は
// 止めない（例外を外へ出さない）。
// レポートには利用者の入力値（カナリアの値を含む）を含めない。

import type { ChatInputCommandInteraction, Guild } from "discord.js";
import { logger } from "../logger.js";
import { stageLabel, type AbuseStage } from "./abuse.js";
import { guildFingerprint } from "./fingerprint.js";

// レポート対象のイベント種別。
export type OpsNotificationKind =
  | "guild_joined"
  | "blocked_guild"
  | "honeypot"
  | "canary"
  | "forbidden"
  | "rate"
  | "disabled_premium"
  | "quota_spam"
  | "stage_up";

// ギルドのスナップショット（レポートに含める判断材料）。
export interface GuildSnapshot {
  guildId: string;
  guildName?: string;
  guildOwnerId?: string;
  memberCount?: number;
}

export interface OpsNotification extends GuildSnapshot {
  kind: OpsNotificationKind;
  // 発生時刻（未指定なら送信時刻）
  occurredAt?: Date;
  // 関係したユーザー ID（任意）
  userId?: string;
  // 現在のギルド合計スコア
  totalScore?: number;
  // 現在の段階
  stage?: AbuseStage;
  // 段階遷移のときの遷移前段階
  previousStage?: AbuseStage;
  // 補足（入力値は入れない）
  detail?: string;
}

// イベント種別の表示名。
const KIND_LABELS: Record<OpsNotificationKind, string> = {
  guild_joined: "Botが未信頼ギルドに追加されました",
  blocked_guild: "ブラックリスト登録済みギルドを検知しました",
  honeypot: "ハニーポット（/debug-admin）が実行されました",
  canary: "カナリア（連携用の公開ID欄）が使われました",
  forbidden: "権限のない管理コマンドの実行が試行されました",
  rate: "短時間の連打（レート超過）を検知しました",
  disabled_premium: "無効な高コスト機能が呼び出されました",
  quota_spam: "クォータ超過後の呼び出しが続いています",
  stage_up: "濫用スコアの段階が上がりました",
};

// 発生時刻を JST の文字列にする。
function formatJst(at: Date): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(at);
}

// discord.js の Guild からスナップショットを作る。
export function snapshotFromGuild(guild: Guild): GuildSnapshot {
  return {
    guildId: guild.id,
    guildName: guild.name,
    guildOwnerId: guild.ownerId,
    memberCount: guild.memberCount,
  };
}

// インタラクションからスナップショットを作る（guild が無い
// テスト用の偽物では ID だけになる）。
export function snapshotFromInteraction(interaction: ChatInputCommandInteraction): GuildSnapshot {
  const guild = interaction.guild;
  if (guild) return snapshotFromGuild(guild);
  return { guildId: interaction.guildId ?? "" };
}

// レポート文を組み立てる（入力値は含めない）。
export function buildOpsMessage(notification: OpsNotification): string {
  const lines = [
    "[p1228] 信頼判断レポート",
    `イベント: ${KIND_LABELS[notification.kind]}（${notification.kind}）`,
    `発生時刻: ${formatJst(notification.occurredAt ?? new Date())} JST`,
    `ギルド: ${notification.guildName ?? "不明"}（ID: ${notification.guildId}、識別子: ${guildFingerprint(notification.guildId)}）`,
    `ギルドオーナーID: ${notification.guildOwnerId ?? "不明"}`,
    `メンバー数: ${notification.memberCount ?? "不明"}`,
  ];
  if (notification.userId) lines.push(`関係ユーザーID: ${notification.userId}`);
  if (notification.totalScore !== undefined && notification.stage !== undefined) {
    lines.push(
      `現在スコア: ${notification.totalScore} / 段階: ${notification.stage}（${stageLabel(notification.stage)}）`,
    );
  }
  if (notification.previousStage !== undefined && notification.stage !== undefined) {
    lines.push(
      `段階遷移: ${notification.previousStage}（${stageLabel(notification.previousStage)}） → ${notification.stage}（${stageLabel(notification.stage)}）`,
    );
  }
  if (notification.detail) lines.push(`補足: ${notification.detail}`);
  if (notification.kind === "stage_up" && notification.stage === 4) {
    lines.push("緊急: スコア上限に達しました。退出の要否はオーナーが判断してください。");
  }
  return lines.join("\n");
}

// 運営へ通報する。送信できたら true、未設定・失敗なら false。
// 例外は投げない。
export async function notifyOps(args: {
  webhookUrl: string | null;
  notification: OpsNotification;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const message = buildOpsMessage(args.notification);
  if (!args.webhookUrl) {
    logger.warn("ops_notification", {
      kind: args.notification.kind,
      guild_id: args.notification.guildId,
      guild_name: args.notification.guildName,
      user_id: args.notification.userId,
      stage: args.notification.stage,
      total_score: args.notification.totalScore,
      delivered: false,
    });
    return false;
  }
  try {
    const fetchFn = args.fetchFn ?? fetch;
    const response = await fetchFn(args.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      logger.warn("ops_notification_failed", {
        kind: args.notification.kind,
        guild_id: args.notification.guildId,
        status: response.status,
      });
      return false;
    }
    return true;
  } catch (error) {
    logger.warn("ops_notification_failed", {
      kind: args.notification.kind,
      guild_id: args.notification.guildId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
