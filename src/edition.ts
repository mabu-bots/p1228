// ==========================================
// エディション判定（private / public）
// ==========================================
// 環境変数 P1228_EDITION で切り替える純粋モジュール。
// 未設定または 'private' は現行の非公開運用（private）、
// 'public' のときだけ公開版の各層（ゲート・濫用対策・指紋）が
// 有効になる。それ以外の値は安全側に倒して private として扱う。

// エディションの種別。
export type Edition = "private" | "public";

// 環境変数からエディションを解決する。
export function editionFromEnv(env: NodeJS.ProcessEnv): Edition {
  return env.P1228_EDITION?.trim().toLowerCase() === "public" ? "public" : "private";
}

// 現在のエディションを返す（env は差し替え可能）。
export function currentEdition(env: NodeJS.ProcessEnv = process.env): Edition {
  return editionFromEnv(env);
}

// 公開版かどうか。
export function isPublic(env: NodeJS.ProcessEnv = process.env): boolean {
  return currentEdition(env) === "public";
}

// 高コスト機能の許可ギルド一覧（P1228_PUBLIC_PREMIUM_GUILDS、
// カンマ区切り）を読む。空要素は除く。
export function premiumGuildIdsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.P1228_PUBLIC_PREMIUM_GUILDS ?? "";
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
