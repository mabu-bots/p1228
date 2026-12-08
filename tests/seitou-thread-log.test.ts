// ==========================================
// スレッド作成ログ（送信先解決・本文整形）のテスト
// ==========================================
// 設定キーの対応、カテゴリー別 → 全体の優先順位（二重送信しない
// こと）、カテゴリー不明時の全体フォールバック、本文の含有要素を
// 検証する。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildThreadCreateLog,
  resolveThreadLogChannel,
  threadLogSettingKey,
} from "../src/seitou/thread-log.js";
import type { StarSettingsMap } from "../src/seitou/settings.js";

function settings(entries: Record<string, unknown>): StarSettingsMap {
  return new Map(Object.entries(entries));
}

test("threadLogSettingKey: 種別と対象IDからキーを作る", () => {
  assert.equal(threadLogSettingKey("thread", ""), "thread");
  assert.equal(threadLogSettingKey("thread", "cat1"), "thread");
  assert.equal(threadLogSettingKey("thread_category", "cat1"), "thread.category.cat1");
  // カテゴリー別で target_id が無い場合は空文字（呼び出し側でエラーにする）。
  assert.equal(threadLogSettingKey("thread_category", ""), "");
});

test("resolveThreadLogChannel: カテゴリー別があれば全体より優先し1件だけ返す", () => {
  const map = settings({
    "log.thread": "all-log",
    "log.thread.category.cat1": "cat-log",
  });
  assert.equal(resolveThreadLogChannel(map, "cat1"), "cat-log");
});

test("resolveThreadLogChannel: カテゴリー別が無ければ全体へフォールバック", () => {
  const map = settings({ "log.thread": "all-log" });
  assert.equal(resolveThreadLogChannel(map, "cat1"), "all-log");
});

test("resolveThreadLogChannel: カテゴリー不明（空文字）でも全体へ送る", () => {
  const map = settings({ "log.thread": "all-log" });
  assert.equal(resolveThreadLogChannel(map, ""), "all-log");
});

test("resolveThreadLogChannel: 他カテゴリーの設定は使わない", () => {
  const map = settings({ "log.thread.category.other": "other-log" });
  assert.equal(resolveThreadLogChannel(map, "cat1"), "");
});

test("resolveThreadLogChannel: 未設定なら空文字", () => {
  assert.equal(resolveThreadLogChannel(settings({}), "cat1"), "");
  assert.equal(resolveThreadLogChannel(settings({}), ""), "");
});

test("buildThreadCreateLog: スレッド名・親・作成者・カテゴリーを含む", () => {
  const text = buildThreadCreateLog({
    threadId: "t1",
    threadName: "相談スレッド",
    parentChannelId: "p1",
    ownerId: "u1",
    categoryId: "cat1",
    categoryName: "雑談",
  });
  assert.match(text, /スレッド作成: <#t1>「相談スレッド」/);
  assert.match(text, /親チャンネル: <#p1>/);
  assert.match(text, /作成者: <@u1>/);
  assert.match(text, /カテゴリー: <#cat1>（雑談）/);
});

test("buildThreadCreateLog: カテゴリー不明時は不明と明記する", () => {
  const text = buildThreadCreateLog({
    threadId: "t1",
    threadName: "スレッド",
    parentChannelId: "p1",
    ownerId: "u1",
    categoryId: "",
  });
  assert.match(text, /カテゴリー: 不明/);
});
