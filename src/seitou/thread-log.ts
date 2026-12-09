// ==========================================
// 星燈のスレッド作成ログ送信先解決
// ==========================================
// VCログ（voice-log.ts）と同じ考え方で、スレッド作成ログの
// 送信先をカテゴリー別に解決する。Discord 非依存の純粋ロジック。

import { getSetting, type StarSettingsMap } from "./settings.js";
import { LOG_COLORS, type LogEmbedSpec } from "./log.js";

// ------------------------------------------
// 種別から設定キーへの対応
// ------------------------------------------
// /logs のスレッド種別から設定キーへの対応。カテゴリー別は
// target_id（カテゴリーID）が無い場合は空文字を返し、
// 呼び出し側でエラーにする（VC種別と同じ作法）。
export function threadLogSettingKey(eventType: string, targetId: string): string {
  switch (eventType) {
    case "thread":
      return "thread";
    case "thread_category":
      return targetId ? `thread.category.${targetId}` : "";
    default:
      return eventType;
  }
}

// スレッド作成ログの送信先を解決する。無ければ空文字。
// 優先順位: カテゴリー別 → 全体。カテゴリー別が設定されていれば
// そこへだけ送り、全体へは送らない（二重送信の防止）。カテゴリーが
// 特定できない場合（空文字）は全体用へフォールバックする。
export function resolveThreadLogChannel(settings: StarSettingsMap, categoryId: string): string {
  const candidates: string[] = [];
  if (categoryId) candidates.push(`log.thread.category.${categoryId}`);
  candidates.push("log.thread");
  for (const key of candidates) {
    const value = getSetting<string>(settings, key, "");
    if (value) return value;
  }
  return "";
}

// ------------------------------------------
// ログ本文の整形
// ------------------------------------------

export interface ThreadCreateLogInput {
  threadId: string;
  threadName: string;
  parentChannelId: string;
  ownerId: string;
  categoryId: string;
  categoryName?: string;
}

// スレッド作成ログの Embed を作る。スレッド名・親チャンネル・
// 作成者・カテゴリーを含める。カテゴリー不明時はその旨を明記する。
export function buildThreadCreateLogEmbed(input: ThreadCreateLogInput): LogEmbedSpec {
  const category = input.categoryId
    ? `<#${input.categoryId}>${input.categoryName ? `（${input.categoryName}）` : ""}`
    : "不明";
  const owner = input.ownerId ? `<@${input.ownerId}>` : "不明";
  const parent = input.parentChannelId ? `<#${input.parentChannelId}>` : "不明";
  return {
    title: "スレッド作成",
    color: LOG_COLORS.blue,
    fields: [
      { name: "スレッド", value: `<#${input.threadId}>「${input.threadName}」` },
      { name: "親チャンネル", value: parent },
      { name: "作成者", value: owner },
      { name: "カテゴリー", value: category },
    ],
  };
}
