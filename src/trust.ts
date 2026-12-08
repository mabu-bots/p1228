// ==========================================
// 信頼モデルの共通定義と環境変数
// ==========================================
// p1228 は単一の挙動で運用し、ギルドごとに「信頼済み」と
// 「未信頼（監視下）」を切り替える。信頼済みギルドでは従来の
// 挙動をそのまま使い、未信頼ギルドでのみ機能ゲートや濫用検知を
// 適用する。信頼リストとブラックリストの永続化は DB 層が担う。

// 既定で信頼するギルド（夜凪）。この ID はオーナー用コマンドでも
// 信頼リストから外せず、ブラックリストにも登録できない。
export const DEFAULT_TRUSTED_GUILD_ID = "1548977830493163523";

// 既定の信頼済みギルドかどうか。
export function isDefaultTrustedGuild(guildId: string): boolean {
  return guildId === DEFAULT_TRUSTED_GUILD_ID;
}

// Bot オーナーのユーザー ID（P1228_OWNER_USER_ID）。
// 未設定なら null を返し、オーナー用コマンドは無効になる。
export function ownerUserIdFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.P1228_OWNER_USER_ID?.trim();
  return raw ? raw : null;
}

// 高コスト機能の許可ギルド一覧（P1228_PREMIUM_GUILDS、カンマ区切り）。
// 旧名称 P1228_PUBLIC_PREMIUM_GUILDS も移行期間として読むが、
// 新しい設定では P1228_PREMIUM_GUILDS を使う。
export function premiumGuildIdsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.P1228_PREMIUM_GUILDS ?? env.P1228_PUBLIC_PREMIUM_GUILDS ?? "";
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

// 運営通報用 Webhook URL（P1228_OPS_WEBHOOK_URL）。未設定は null。
export function opsWebhookUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.P1228_OPS_WEBHOOK_URL?.trim();
  return raw ? raw : null;
}
