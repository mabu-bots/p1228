// ==========================================
// 星燈の依存一式（ハンドラへ渡す束）
// ==========================================
import type { Client } from "discord.js";
import type { Store } from "../db/index.js";
import type { StarSettings } from "./settings.js";
import type { SeitouState } from "./state.js";

export interface SeitouDeps {
  // DB 層（Phase 1 の Store）
  store: Store;
  // ギルド設定の読み書き
  settings: StarSettings;
  // インメモリのスナップショット
  state: SeitouState;
  // discord.js のクライアント（星燈）
  client: Client;
  // llama-server のベース URL（/ai 用。config から）
  llamaBaseUrl: string;
  // Bot オーナーのユーザー ID（未設定なら null。オーナー用コマンド用）
  ownerUserId?: string | null;
  // 高コスト機能の許可ギルド ID 一覧（未信頼ギルド用）
  premiumGuildIds?: readonly string[];
  // 運営通報用 Webhook URL（信頼判断レポート用。未設定なら null）
  opsWebhookUrl?: string | null;
  // 運営通報の送信関数（テスト差し替え用）
  fetchFn?: typeof fetch;
  // 現在時刻の取得（テスト差し替え用。レート検知・タールピット用）
  now?: () => Date;
}

// そのギルドが信頼済みかどうか（信頼モデル）。
export function isTrusted(deps: SeitouDeps, guildId: string): boolean {
  return deps.store.isTrustedGuild(guildId);
}

// deps の現在時刻を解決する（未指定は実時計）。
export function nowOf(deps: SeitouDeps): Date {
  return deps.now ? deps.now() : new Date();
}
