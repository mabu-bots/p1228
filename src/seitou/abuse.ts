// ==========================================
// 濫用スコアとタールピット（純粋ロジック）
// ==========================================
// 未信頼ギルドの悪用検知の中心。イベント種別ごとの加算点、
// ギルド合計スコアから決まる段階、タールピットの決定的な
// 疑似乱数をここに集約する。永続化は DB 層（abuse_scores）、
// 記録とレポート送信は abuse-service.ts が担う。処分（退出）は
// オーナーが判断するため、ここでは自動退出を行わない。
// 検知・記録・制限・遅延までで、反撃的な挙動は持たない。

import { createHash } from "node:crypto";

// ------------------------------------------
// 加算点
// ------------------------------------------

// 濫用イベント種別ごとの加算点。
export const ABUSE_POINTS = {
  // レート超過（短時間の連打）
  rate: 2,
  // 権限なしの管理コマンド試行
  forbidden: 5,
  // 無効な高コスト機能の呼び出し
  disabled_premium: 3,
  // ハニーポット（ダミーコマンド）の実行
  honeypot: 20,
  // カナリア（ダミー連携サブコマンドへの値送信）
  canary: 30,
  // クォータ超過後の呼び出し
  quota_spam: 3,
} as const;

export type AbuseEventKind = keyof typeof ABUSE_POINTS;

// ------------------------------------------
// 段階
// ------------------------------------------

// 段階の境界（ギルド内合計スコアの下限）。
// 0=通常(<20), 1=注意(20-49, 無変化), 2=タールピット(50-99),
// 3=機能全停止(100-199), 4=機能全停止＋緊急レポート(>=200)
export const ABUSE_STAGE_THRESHOLDS: readonly number[] = [0, 20, 50, 100, 200];

export type AbuseStage = 0 | 1 | 2 | 3 | 4;

// 段階の表示名（レポートとオーナー用コマンドで使う）。
export const ABUSE_STAGE_LABELS: readonly string[] = [
  "通常",
  "注意",
  "タールピット",
  "機能全停止",
  "機能全停止（緊急）",
];

// 段階の表示名を返す。
export function stageLabel(stage: AbuseStage): string {
  return ABUSE_STAGE_LABELS[stage] ?? `段階${stage}`;
}

// ギルド合計スコアから段階を決める。
export function stageForScore(totalScore: number): AbuseStage {
  let stage = 0;
  for (let index = 0; index < ABUSE_STAGE_THRESHOLDS.length; index++) {
    if (totalScore >= ABUSE_STAGE_THRESHOLDS[index]!) stage = index;
  }
  return stage as AbuseStage;
}

// ------------------------------------------
// レート検知
// ------------------------------------------

// レート判定の窓と上限（この窓の中で上限を超えたら超過）。
export const RATE_WINDOW_MS = 10_000;
export const RATE_LIMIT = 5;

// タイムスタンプ列からレート超過かどうかを判定する純粋関数。
// 窓の中の件数が上限を超えていたら true。
export function isRateExceeded(
  timestamps: readonly number[],
  nowMs: number,
  windowMs: number = RATE_WINDOW_MS,
  limit: number = RATE_LIMIT,
): boolean {
  const count = timestamps.filter((ts) => nowMs - ts < windowMs).length;
  return count > limit;
}

// キー（ギルド:ユーザー）ごとの直近呼び出しを保持する検知器。
export class RateTracker {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number = RATE_WINDOW_MS,
    private readonly limit: number = RATE_LIMIT,
  ) {}

  // 呼び出しを1件記録し、レート超過なら true を返す。
  check(key: string, nowMs: number): boolean {
    const kept = (this.hits.get(key) ?? []).filter((ts) => nowMs - ts < this.windowMs);
    kept.push(nowMs);
    this.hits.set(key, kept);
    return isRateExceeded(kept, nowMs, this.windowMs, this.limit);
  }
}

// ------------------------------------------
// タールピット
// ------------------------------------------

// 段階2で応答前に挟む遅延（ミリ秒）。setTimeout で待つだけで、
// 自側の資源消費は最小限に留める。
export const TARPIT_DELAY_MS = 3_000;

// フェイクエラーを返す確率。
export const TARPIT_FAKE_ERROR_RATE = 0.3;

// フェイクエラーの文面候補（通常の失敗に見える文面のみ）。
export const FAKE_ERROR_MESSAGES: readonly string[] = [
  "処理中にエラーが発生しました。時間をおいて再度お試しください。",
  "ただいま混み合っています。しばらくしてからお試しください。",
  "応答の取得に失敗しました。時間をおいて再度お試しください。",
];

// ギルド＋ユーザー＋時刻分から決定的に [0, 1) の値を導く。
// 同じ分の中では同じ値になり、テストで再現できる。
export function tarpitRoll(guildId: string, userId: string, at: Date): number {
  const minute = Math.floor(at.getTime() / 60_000);
  const digest = createHash("sha256").update(`${guildId}:${userId}:${minute}`).digest();
  return digest.readUInt32BE(0) / 2 ** 32;
}

// 段階2でフェイクエラーを返すかどうか。
export function shouldReturnFakeError(guildId: string, userId: string, at: Date): boolean {
  return tarpitRoll(guildId, userId, at) < TARPIT_FAKE_ERROR_RATE;
}

// フェイクエラーの文面を決定的に選ぶ。
export function pickFakeErrorMessage(guildId: string, userId: string, at: Date): string {
  const roll = tarpitRoll(guildId, userId, at);
  const index = Math.min(
    FAKE_ERROR_MESSAGES.length - 1,
    Math.floor(roll * FAKE_ERROR_MESSAGES.length),
  );
  return FAKE_ERROR_MESSAGES[index]!;
}
