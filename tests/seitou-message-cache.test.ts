// ==========================================
// メッセージキャッシュ（監査ログ用）のテスト
// ==========================================
// 容量・TTL の有界性、本文の切り詰め、削除・編集・一括削除の
// ログ整形（キャッシュ有無の両分岐）を検証する。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MessageCache,
  buildBulkDeleteLog,
  buildMessageDeleteLog,
  buildMessageEditLog,
  excerptContent,
} from "../src/seitou/message-cache.js";

function entry(overrides: Partial<Parameters<MessageCache["put"]>[0]> = {}) {
  return {
    guildId: "g1",
    channelId: "c1",
    messageId: "m1",
    authorId: "u1",
    authorName: "名前",
    content: "こんにちは",
    attachmentCount: 0,
    ...overrides,
  };
}

test("put/get: 記録した本文を引ける", () => {
  const cache = new MessageCache();
  cache.put(entry());
  const got = cache.get("g1", "c1", "m1");
  assert.equal(got?.content, "こんにちは");
  assert.equal(got?.authorId, "u1");
  assert.equal(cache.get("g1", "c1", "missing"), null);
});

test("put: 本文は上限コードポイントで切り詰められる", () => {
  const cache = new MessageCache({ maxContentLength: 5 });
  cache.put(entry({ content: "あいうえおかき" }));
  assert.equal(cache.get("g1", "c1", "m1")?.content, "あいうえお");
});

test("TTL: 保持期間を過ぎたエントリは引けない", () => {
  let now = 1_000_000;
  const cache = new MessageCache({ ttlMs: 1000, now: () => now });
  cache.put(entry());
  now += 999;
  assert.notEqual(cache.get("g1", "c1", "m1"), null);
  now += 1;
  assert.equal(cache.get("g1", "c1", "m1"), null);
  assert.equal(cache.size, 0);
});

test("容量: 上限を超えたら古い順に捨てる", () => {
  const cache = new MessageCache({ maxEntries: 2 });
  cache.put(entry({ messageId: "m1" }));
  cache.put(entry({ messageId: "m2" }));
  cache.put(entry({ messageId: "m3" }));
  assert.equal(cache.size, 2);
  assert.equal(cache.get("g1", "c1", "m1"), null);
  assert.notEqual(cache.get("g1", "c1", "m3"), null);
});

test("put: 同じメッセージの再記録は新しい方で上書きする", () => {
  const cache = new MessageCache({ maxEntries: 1 });
  cache.put(entry({ content: "前" }));
  cache.put(entry({ content: "後" }));
  assert.equal(cache.size, 1);
  assert.equal(cache.get("g1", "c1", "m1")?.content, "後");
});

test("updateContent: 編集後の本文へ更新し、無いエントリは作らない", () => {
  const cache = new MessageCache();
  cache.updateContent("g1", "c1", "m1", "編集後");
  assert.equal(cache.get("g1", "c1", "m1"), null);
  cache.put(entry());
  cache.updateContent("g1", "c1", "m1", "編集後");
  assert.equal(cache.get("g1", "c1", "m1")?.content, "編集後");
});

test("remove / clearGuild / listByIds", () => {
  const cache = new MessageCache();
  cache.put(entry({ messageId: "m1" }));
  cache.put(entry({ messageId: "m2", guildId: "g2" }));
  assert.deepEqual(
    cache.listByIds("g1", "c1", ["m1", "missing"]).map((e) => e.messageId),
    ["m1"],
  );
  cache.remove("g1", "c1", "m1");
  assert.equal(cache.get("g1", "c1", "m1"), null);
  cache.clearGuild("g2");
  assert.equal(cache.get("g2", "c1", "m2"), null);
});

test("excerptContent: 空本文と長い本文の扱い", () => {
  assert.equal(excerptContent(""), "（本文なし）");
  assert.equal(excerptContent("短い"), "短い");
  const long = excerptContent("あ".repeat(600));
  assert.ok(long.endsWith("…"));
  assert.equal(Array.from(long).length, 501);
});

test("buildMessageDeleteLog: キャッシュ有無で本文の付き方が変わる", () => {
  const cache = new MessageCache();
  cache.put(entry({ attachmentCount: 2 }));
  const withCache = buildMessageDeleteLog(cache.get("g1", "c1", "m1"), {
    channelId: "c1",
    messageId: "m1",
  });
  assert.match(withCache, /メッセージ削除: <#c1> \/ `m1`/);
  assert.match(withCache, /投稿者: <@u1> \(名前\)/);
  assert.match(withCache, /本文: こんにちは/);
  assert.match(withCache, /添付: 2件/);

  const without = buildMessageDeleteLog(null, { channelId: "c1", messageId: "m9" });
  assert.match(without, /本文: （キャッシュにありません）/);
});

test("buildMessageEditLog: 変更前後の本文を並べる", () => {
  const cache = new MessageCache();
  cache.put(entry({ content: "編集前" }));
  const log = buildMessageEditLog(cache.get("g1", "c1", "m1"), "編集後", {
    channelId: "c1",
    messageId: "m1",
  });
  assert.match(log, /変更前: 編集前/);
  assert.match(log, /変更後: 編集後/);

  const unknown = buildMessageEditLog(null, null, { channelId: "c1", messageId: "m2" });
  assert.match(unknown, /変更前: （キャッシュにありません）/);
  assert.match(unknown, /変更後: （取得できませんでした）/);
});

test("buildBulkDeleteLog: 件数とキャッシュ分の要約、上限を超えたら残数を添える", () => {
  const cache = new MessageCache();
  for (let i = 1; i <= 7; i++) {
    cache.put(entry({ messageId: `m${i}`, content: `本文${i}` }));
  }
  const entries = cache.listByIds("g1", "c1", ["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
  const log = buildBulkDeleteLog(entries, { channelId: "c1", total: 10 });
  assert.match(log, /^10件のメッセージを一括削除: <#c1>/);
  assert.match(log, /- <@u1>: 本文1/);
  assert.match(log, /ほか 2 件（キャッシュ分）/);
  assert.equal(
    buildBulkDeleteLog([], { channelId: "c1", total: 3 }),
    "3件のメッセージを一括削除: <#c1>",
  );
});
