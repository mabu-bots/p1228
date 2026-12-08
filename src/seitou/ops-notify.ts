// ==========================================
// 運営通報（段階上昇・カナリア使用の通知）
// ==========================================
// 環境変数 P1228_OPS_WEBHOOK_URL があれば Webhook へ POST し、
// 未設定なら logger に残すだけにする。送信に失敗しても本処理は
// 止めない（例外を外へ出さない）。
// 通報にはギルド指紋と段階・スコアだけを含め、利用者の入力値
// （カナリアの値を含む）は絶対に含めない。

import { logger } from "../logger.js";
import { guildFingerprint } from "./fingerprint.js";

// 通報の種別。
export type OpsNotificationKind = "stage_up" | "canary" | "guild_leave";

export interface OpsNotification {
  kind: OpsNotificationKind;
  guildId: string;
  // 関係したユーザー ID（任意。カナリア・ハニーポット経由で記録）
  userId?: string;
  // 遷移後の段階（stage_up / guild_leave のとき）
  stage?: number;
  // 遷移後のギルド合計スコア
  totalScore?: number;
}

// 通報文を組み立てる（入力値は含めない）。
export function buildOpsMessage(notification: OpsNotification): string {
  const lines = [
    `[p1228 public] 運営通報: ${notification.kind}`,
    `guild=${notification.guildId} fp=${guildFingerprint(notification.guildId)}`,
  ];
  if (notification.userId) lines.push(`user=${notification.userId}`);
  if (notification.stage !== undefined) lines.push(`stage=${notification.stage}`);
  if (notification.totalScore !== undefined) lines.push(`total_score=${notification.totalScore}`);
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
