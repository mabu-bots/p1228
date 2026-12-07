// ==========================================
// イベントログの送信
// ==========================================
// 設定キー `log.<種別>` に送信先チャンネルがあれば、そこへ
// ログ本文を送る（旧 sendLog 相当）。メッセージの削除・編集ログ
// には、直近キャッシュ（message-cache.ts）にある場合だけ本文を
// 含める（2026-12-07 の判断記録。DESIGN 参照）。

import type { SeitouDeps } from "./deps.js";
import { getSetting, type StarSettingsMap } from "./settings.js";
import { sendChannelMessage } from "./discord-ops.js";
import { errorMessage } from "./shared.js";
import { logger } from "../logger.js";

// ログを送信する。送信先未設定なら何もしない。送信失敗は
// 本処理を止めないよう、警告ログに残すだけにする。
export async function sendLog(
  deps: SeitouDeps,
  settings: StarSettingsMap,
  key: string,
  content: string,
): Promise<void> {
  const channelId = getSetting<string>(settings, `log.${key}`, "");
  if (!channelId) return;
  try {
    await sendChannelMessage(deps.client, channelId, content);
  } catch (error) {
    logger.warn("log_send_failed", { key, error: errorMessage(error) });
  }
}
