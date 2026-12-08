// ==========================================
// 高コスト機能の隔離（公開版の許可リストと日次クォータ）
// ==========================================
// 公開版では /ai と読み上げは既定で無効。環境変数
// P1228_PUBLIC_PREMIUM_GUILDS の許可リストに入ったギルドだけが
// 解禁され、解禁後も日次クォータで上限を設ける。
// ここは純粋関数のみ。使用量の永続化は DB 層（premium_usage）。

// 高コスト機能の種別。
export type PremiumKind = "ai" | "readaloud";

// 日次クォータ（ギルド単位・JST の日付基準）。
// ai は回数、readaloud は文字数。
export const PREMIUM_QUOTA: Readonly<Record<PremiumKind, { dailyLimit: number; unit: string }>> = {
  ai: { dailyLimit: 20, unit: "回" },
  readaloud: { dailyLimit: 5000, unit: "文字" },
};

// クォータの集計キーになる日付（JST の YYYY-MM-DD）。
export function premiumDayKey(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

// 許可リストに含まれるギルドかどうか。
export function isPremiumGuildAllowed(guildId: string, allowedGuilds: readonly string[]): boolean {
  return allowedGuilds.includes(guildId);
}

// 判定結果。reason は案内文と濫用スコア種別の対応付けに使う。
export type PremiumDecision =
  { allowed: true } | { allowed: false; reason: "not_allowlisted" | "quota_exceeded" };

// 高コスト機能を使えるかどうかを判定する。
// usedToday は当日の使用量（ai=回数、readaloud=文字数）、
// amount は今回の消費量（ai は 1、readaloud は文字数）。
export function decidePremium(args: {
  guildId: string;
  allowedGuilds: readonly string[];
  usedToday: number;
  amount: number;
  kind: PremiumKind;
}): PremiumDecision {
  if (!isPremiumGuildAllowed(args.guildId, args.allowedGuilds)) {
    return { allowed: false, reason: "not_allowlisted" };
  }
  if (args.usedToday + args.amount > PREMIUM_QUOTA[args.kind].dailyLimit) {
    return { allowed: false, reason: "quota_exceeded" };
  }
  return { allowed: true };
}
