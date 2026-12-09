// ==========================================
// メッセージキャッシュ（監査ログ用）のテスト
// ==========================================
// 容量・TTL の有界性、本文の切り詰め、削除・編集・一括削除の
// ログ整形（キャッシュ有無の両分岐）を検証する。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MessageCache,
  bodyTextOf,
  buildBulkDeleteLogEmbed,
  buildMessageDeleteLogEmbed,
  buildMessageEditLogEmbed,
  excerptContent,
  flattenAttachments,
  flattenEmbeds,
  formatBytes,
  shouldLogMessageEdit,
} from "../src/seitou/message-cache.js";
import type { LogEmbedSpec } from "../src/seitou/log.js";

// Embed のフィールド値を名前で引く（無ければ空文字）。
function fieldValue(spec: LogEmbedSpec, name: string): string {
  return spec.fields?.find((field) => field.name === name)?.value ?? "";
}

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

test("flattenEmbeds: タイトル・本文・フィールド・フッターを平文化する", () => {
  const text = flattenEmbeds([
    {
      author: { name: "サーバーお知らせ" },
      title: "【テスト】お知らせ",
      description: "説明文",
      fields: [
        { name: "発生日時", value: "2026年12月9日 13:12" },
        { name: "対応状況", value: "復旧作業中" },
      ],
      footer: { text: "自動お知らせ" },
    },
    {},
    { title: null, description: null, fields: [] },
  ]);
  assert.equal(
    text,
    [
      "サーバーお知らせ",
      "【テスト】お知らせ",
      "説明文",
      "発生日時: 2026年12月9日 13:12",
      "対応状況: 復旧作業中",
      "自動お知らせ",
    ].join("\n"),
  );
  assert.equal(flattenEmbeds([]), "");
});

test("bodyTextOf: 本文と Embed 平文を連結し、空は落とす", () => {
  assert.equal(bodyTextOf("本文", "埋め込み"), "本文\n埋め込み");
  assert.equal(bodyTextOf("", "埋め込み"), "埋め込み");
  assert.equal(bodyTextOf("本文", ""), "本文");
  assert.equal(bodyTextOf("", ""), "");
});

test("put: Embed 平文も切り詰めて保持する", () => {
  const cache = new MessageCache({ maxContentLength: 5 });
  cache.put(entry({ content: "", embedsText: "あいうえおかき" }));
  assert.equal(cache.get("g1", "c1", "m1")?.embedsText, "あいうえお");
});

test("buildMessageDeleteLogEmbed: キャッシュ有無で本文の付き方が変わる", () => {
  const cache = new MessageCache();
  cache.put(entry({ attachmentCount: 2 }));
  const withCache = buildMessageDeleteLogEmbed(cache.get("g1", "c1", "m1"), {
    channelId: "c1",
    messageId: "m1",
  });
  assert.equal(withCache.title, "メッセージ削除");
  assert.equal(fieldValue(withCache, "チャンネル"), "<#c1>");
  assert.equal(fieldValue(withCache, "メッセージID"), "`m1`");
  assert.equal(fieldValue(withCache, "投稿者"), "<@u1> (名前)");
  assert.equal(fieldValue(withCache, "本文"), "こんにちは");
  assert.equal(fieldValue(withCache, "添付"), "2件");

  const without = buildMessageDeleteLogEmbed(null, { channelId: "c1", messageId: "m9" });
  assert.equal(fieldValue(without, "本文"), "（キャッシュにありません）");
});

test("buildMessageDeleteLogEmbed: Embed だけの投稿は本文に Embed の中身が残る", () => {
  const cache = new MessageCache();
  cache.put(
    entry({
      content: "",
      embedsText: flattenEmbeds([
        { title: "【テスト】お知らせ形式の確認", fields: [{ name: "対応状況", value: "確認用" }] },
      ]),
    }),
  );
  const spec = buildMessageDeleteLogEmbed(cache.get("g1", "c1", "m1"), {
    channelId: "c1",
    messageId: "m1",
  });
  const body = fieldValue(spec, "本文");
  assert.notEqual(body, "（本文なし）");
  assert.match(body, /【テスト】お知らせ形式の確認/);
  assert.match(body, /対応状況: 確認用/);
});

test("flattenAttachments: ファイル名・種類・大きさ・URL を平文化する", () => {
  assert.equal(formatBytes(500), "500B");
  assert.equal(formatBytes(2048), "2.0KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.0MB");
  const text = flattenAttachments([
    { name: "画像.png", url: "https://example.invalid/a.png", contentType: "image/png", size: 2048 },
    { name: "文書.pdf", url: "https://example.invalid/b.pdf", contentType: null, size: null },
  ]);
  assert.equal(
    text,
    [
      "画像.png (image/png, 2.0KB)",
      "https://example.invalid/a.png",
      "文書.pdf",
      "https://example.invalid/b.pdf",
    ].join("\n"),
  );
  assert.equal(flattenAttachments([]), "");
});

test("buildMessageDeleteLogEmbed: ファイルだけの投稿は添付欄に明細が残る", () => {
  const cache = new MessageCache();
  cache.put(
    entry({
      content: "",
      attachmentsText: flattenAttachments([
        { name: "写真.jpg", url: "https://example.invalid/p.jpg", contentType: "image/jpeg", size: 10240 },
      ]),
      attachmentCount: 1,
    }),
  );
  const spec = buildMessageDeleteLogEmbed(cache.get("g1", "c1", "m1"), {
    channelId: "c1",
    messageId: "m1",
  });
  assert.equal(fieldValue(spec, "本文"), "（本文なし）");
  const files = fieldValue(spec, "添付");
  assert.match(files, /写真\.jpg \(image\/jpeg, 10\.0KB\)/);
  assert.match(files, /https:\/\/example\.invalid\/p\.jpg/);
});

test("shouldLogMessageEdit: 自動更新は記録せず、実際の編集だけ記録する", () => {
  const cache = new MessageCache();
  cache.put(entry({ content: "本文", embedsText: "" }));
  const before = cache.get("g1", "c1", "m1");
  // リンク展開などの自動更新（editedTimestamp なし）は記録しない
  assert.equal(
    shouldLogMessageEdit(before, { content: "本文", embedsText: "展開された Embed" }, null),
    false,
  );
  // 内容が変わっていない更新は記録しない
  assert.equal(shouldLogMessageEdit(before, { content: "本文", embedsText: "" }, 123), false);
  // 本文が変わった編集は記録する
  assert.equal(shouldLogMessageEdit(before, { content: "編集後", embedsText: "" }, 123), true);
  // Embed だけが変わった編集も記録する
  assert.equal(shouldLogMessageEdit(before, { content: "本文", embedsText: "新しい Embed" }, 123), true);
  // キャッシュが無くても、編集の印があれば記録する（変更後は取得不可でも）
  assert.equal(shouldLogMessageEdit(null, null, 123), true);
  assert.equal(shouldLogMessageEdit(null, null, null), false);
});

test("buildMessageEditLogEmbed: 変更前後の本文を並べる", () => {
  const cache = new MessageCache();
  cache.put(entry({ content: "編集前" }));
  const log = buildMessageEditLogEmbed(
    cache.get("g1", "c1", "m1"),
    { content: "編集後", embedsText: "" },
    { channelId: "c1", messageId: "m1" },
  );
  assert.equal(fieldValue(log, "変更前"), "編集前");
  assert.equal(fieldValue(log, "変更後"), "編集後");

  const unknown = buildMessageEditLogEmbed(null, null, { channelId: "c1", messageId: "m2" });
  assert.equal(fieldValue(unknown, "変更前"), "（キャッシュにありません）");
  assert.equal(fieldValue(unknown, "変更後"), "（取得できませんでした）");
});

test("buildBulkDeleteLogEmbed: 件数とキャッシュ分の要約、上限を超えたら残数を添える", () => {
  const cache = new MessageCache();
  for (let i = 1; i <= 7; i++) {
    cache.put(entry({ messageId: `m${i}`, content: `本文${i}` }));
  }
  const entries = cache.listByIds("g1", "c1", ["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
  const spec = buildBulkDeleteLogEmbed(entries, { channelId: "c1", total: 10 });
  assert.equal(spec.title, "メッセージ一括削除");
  assert.equal(fieldValue(spec, "件数"), "10件");
  const samples = fieldValue(spec, "本文（キャッシュ分）");
  assert.match(samples, /- <@u1>: 本文1/);
  assert.match(samples, /ほか 2 件（キャッシュ分）/);

  const empty = buildBulkDeleteLogEmbed([], { channelId: "c1", total: 3 });
  assert.equal(fieldValue(empty, "件数"), "3件");
  assert.equal(fieldValue(empty, "本文（キャッシュ分）"), "");
});

test("buildBulkDeleteLogEmbed: ファイルだけの投稿は要約にファイル名が出る", () => {
  const cache = new MessageCache();
  cache.put(
    entry({
      messageId: "mf",
      content: "",
      attachmentsText: flattenAttachments([
        { name: "動画.mp4", url: "https://example.invalid/v.mp4", contentType: "video/mp4", size: 1024 },
      ]),
      attachmentCount: 1,
    }),
  );
  const entries = cache.listByIds("g1", "c1", ["mf"]);
  const spec = buildBulkDeleteLogEmbed(entries, { channelId: "c1", total: 1 });
  assert.match(fieldValue(spec, "本文（キャッシュ分）"), /動画\.mp4/);
});
