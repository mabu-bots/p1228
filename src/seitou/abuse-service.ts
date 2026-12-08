// ==========================================
// 濫用スコアの記録と信頼判断レポート
// ==========================================
// 未信頼ギルドでの検知イベントを DB へ記録し、イベントごとに
// 運営通報（信頼判断レポート）を送る。段階が上がったときは
// 段階遷移のレポートも送る。段階の上限（段階4）でも自動退出は
// せず、機能全停止と緊急レポートまでに留める。退出させるかは
// オーナーが /owner のブラックリスト登録で判断する。
// 純粋な計算は abuse.ts、通報の送信は ops-notify.ts が担う。

import { logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import { ABUSE_POINTS, stageForScore, type AbuseEventKind, type AbuseStage } from "./abuse.js";
import { notifyOps, type GuildSnapshot } from "./ops-notify.js";

export interface AbuseRecordResult {
  // 加算後のそのユーザーのスコア
  userScore: number;
  // 加算後のギルド合計スコア
  guildTotal: number;
  // 加算前の段階
  previousStage: AbuseStage;
  // 加算後の段階
  stage: AbuseStage;
}

// 濫用イベント種別とレポート種別は同じ名前で対応する。
const REPORT_KIND = {
  rate: "rate",
  forbidden: "forbidden",
  disabled_premium: "disabled_premium",
  honeypot: "honeypot",
  canary: "canary",
  quota_spam: "quota_spam",
} as const;

// 濫用イベントを記録し、判断材料レポートを送る。
// 呼び出しは未信頼ギルドに限る（信頼済みギルドは対象外）。
export async function recordAbuse(
  deps: SeitouDeps,
  args: {
    guildId: string;
    userId: string;
    kind: AbuseEventKind;
    guild?: GuildSnapshot;
    occurredAt?: Date;
  },
): Promise<AbuseRecordResult> {
  const previousStage = stageForScore(deps.store.getGuildAbuseTotal(args.guildId));
  const userScore = deps.store.addAbuseScore(args.guildId, args.userId, ABUSE_POINTS[args.kind]);
  const guildTotal = deps.store.getGuildAbuseTotal(args.guildId);
  const stage = stageForScore(guildTotal);
  const snapshot: GuildSnapshot = args.guild ?? { guildId: args.guildId };
  const occurredAt = args.occurredAt ?? (deps.now ? deps.now() : new Date());

  logger.warn("abuse_event", {
    guild_id: args.guildId,
    user_id: args.userId,
    kind: args.kind,
    stage,
    total_score: guildTotal,
  });
  await notifyOps({
    webhookUrl: deps.opsWebhookUrl ?? null,
    fetchFn: deps.fetchFn,
    notification: {
      ...snapshot,
      kind: REPORT_KIND[args.kind],
      occurredAt,
      userId: args.userId,
      stage,
      totalScore: guildTotal,
    },
  });

  if (stage > previousStage) {
    logger.warn("abuse_stage_up", {
      guild_id: args.guildId,
      user_id: args.userId,
      kind: args.kind,
      previous_stage: previousStage,
      stage,
      total_score: guildTotal,
    });
    await notifyOps({
      webhookUrl: deps.opsWebhookUrl ?? null,
      fetchFn: deps.fetchFn,
      notification: {
        ...snapshot,
        kind: "stage_up",
        occurredAt,
        userId: args.userId,
        previousStage,
        stage,
        totalScore: guildTotal,
      },
    });
  }
  return { userScore, guildTotal, previousStage, stage };
}
