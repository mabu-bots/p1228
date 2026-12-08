// ==========================================
// 星燈の依存一式（ハンドラへ渡す束）
// ==========================================
import type { Client } from "discord.js";
import type { Store } from "../db/index.js";
import { currentEdition, type Edition } from "../edition.js";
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
  // エディション（未指定なら環境変数から解決する。公開版の各層用）
  edition?: Edition;
  // 高コスト機能の許可ギルド ID 一覧（公開版用）
  premiumGuildIds?: readonly string[];
  // 運営通報用 Webhook URL（公開版用。未設定なら null）
  opsWebhookUrl?: string | null;
  // 運営通報の送信関数（テスト差し替え用）
  fetchFn?: typeof fetch;
  // 現在時刻の取得（テスト差し替え用。レート検知・タールピット用）
  now?: () => Date;
}

// deps のエディションを解決する（未指定は環境変数）。
export function editionOf(deps: SeitouDeps): Edition {
  return deps.edition ?? currentEdition();
}

// deps の現在時刻を解決する（未指定は実時計）。
export function nowOf(deps: SeitouDeps): Date {
  return deps.now ? deps.now() : new Date();
}
