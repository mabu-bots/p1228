// ==========================================
// 📚 p1228 エントリポイント
// ==========================================
// 📚 1コードベースから5 Bot（星燈 / 影縫 / 月結 / 言ノ葉 / 紡言）を
// 起動する入口。起動引数で Bot を選ぶ（無指定または "all" で全 Bot）。
//
//   node dist/src/index.js              → 全 Bot
//   node dist/src/index.js general      → 星燈のみ
//   node dist/src/index.js backstage    → 影縫のみ
//   node dist/src/index.js tsuyu        → 月結のみ
//   node dist/src/index.js read_aloud_a → 言ノ葉のみ
//   node dist/src/index.js read_aloud_b → 紡言のみ
//
// 📌 星燈は Phase 2、言ノ葉・紡言は Phase 3 で実装済み。
// 影縫はメインボットの分割で追加したイベント自動処理専用 Bot。
// 月結は公式サイト連携の通知専用 Bot。
// トークン未設定の Bot は、その旨を明確に表示して正常終了する
// （土台フェーズの方針）。

import { loadConfig, missingTokenBots, selectBotIds, type BotId } from "./config.js";
import { startBackstageBot } from "./bots/backstage.js";
import { startTsuyuBot } from "./bots/tsuyu.js";
import { startGeneralBot } from "./bots/general.js";
import { startReadAloudBot } from "./bots/read-aloud.js";

const log = (message: string) => console.log(`[${new Date().toISOString()}] ${message}`);

// ------------------------------------------
// 📚 起動処理
// ------------------------------------------
async function main(): Promise<void> {
  const config = loadConfig();

  // 📌 起動対象の決定（未知の指定は使い方を出して異常終了）
  let targets: BotId[];
  try {
    targets = selectBotIds(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  // 🔑 トークン未設定の Bot は明確に知らせて対象から外す
  const missing = missingTokenBots(config, targets);
  for (const bot of missing) {
    log(
      `${bot.displayName}（${bot.id}）: 環境変数 ${bot.tokenEnvName} が設定されていないため起動しません`,
    );
  }
  const runnable = targets.filter((id) => config.bots[id].token !== null);

  if (runnable.length === 0) {
    log("起動できる Bot がありません。.env を確認してください（.env.example 参照）");
    return;
  }

  for (const id of runnable) {
    if (id === "general") {
      // 🤖 星燈（表側）: Phase 2 で実装済み。
      await startGeneralBot(config);
    } else if (id === "backstage") {
      // 🎬 影縫: イベント自動処理専用。
      await startBackstageBot(config);
    } else if (id === "tsuyu") {
      // 🌙 月結: 公式サイト連携の通知専用。
      await startTsuyuBot(config);
    } else {
      // 🔊 言ノ葉・紡言: Phase 3 で実装済み（同一コードを Bot ごとに起動）。
      await startReadAloudBot(config, id);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
