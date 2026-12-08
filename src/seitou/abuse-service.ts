// ==========================================
// 濫用スコアの記録と段階遷移時の副作用
// ==========================================
// スコア加算（DB 永続化）を行い、ギルド段階が上がったときだけ
// 運営通報を送る。段階4への遷移時は通報に加えてギルドから
// 一度だけ退出する（遷移時のみ発火するため、再呼び出しで
// 退出が繰り返されることはない）。
// 純粋な計算は abuse.ts、通報の送信は ops-notify.ts が担う。

import { logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import { ABUSE_POINTS, stageForScore, type AbuseEventKind, type AbuseStage } from "./abuse.js";
import { notifyOps } from "./ops-notify.js";
import { errorMessage } from "./shared.js";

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

// 濫用イベントを記録する。段階が上がったら運営へ通報し、
// 段階4へ上がった場合はギルドから退出する。
export async function recordAbuse(
  deps: SeitouDeps,
  args: { guildId: string; userId: string; kind: AbuseEventKind },
): Promise<AbuseRecordResult> {
  const previousStage = stageForScore(deps.store.getGuildAbuseTotal(args.guildId));
  const userScore = deps.store.addAbuseScore(args.guildId, args.userId, ABUSE_POINTS[args.kind]);
  const guildTotal = deps.store.getGuildAbuseTotal(args.guildId);
  const stage = stageForScore(guildTotal);

  if (stage > previousStage) {
    logger.warn("abuse_stage_up", {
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
        kind: "stage_up",
        guildId: args.guildId,
        userId: args.userId,
        stage,
        totalScore: guildTotal,
      },
    });
    if (stage === 4) {
      await leaveGuild(deps, args.guildId, guildTotal);
    }
  }
  return { userScore, guildTotal, previousStage, stage };
}

// 段階4の自動退出。失敗しても記録のみで続行する。
async function leaveGuild(deps: SeitouDeps, guildId: string, guildTotal: number): Promise<void> {
  await notifyOps({
    webhookUrl: deps.opsWebhookUrl ?? null,
    fetchFn: deps.fetchFn,
    notification: { kind: "guild_leave", guildId, stage: 4, totalScore: guildTotal },
  });
  try {
    const guild = await deps.client.guilds.fetch(guildId);
    await guild.leave();
    logger.warn("abuse_guild_left", { guild_id: guildId, total_score: guildTotal });
  } catch (error) {
    logger.error("abuse_guild_leave_failed", {
      guild_id: guildId,
      error: errorMessage(error),
    });
  }
}
