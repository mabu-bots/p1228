// ==========================================
// 星燈グループ (c) VC自動生成のテスト
// ==========================================
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveBanquetBaseName,
  numberedVoiceChannelName,
  takeNextVcNumber,
  tempVoiceChannelName,
  toKanjiNumeral,
  type VcAutoCounters,
} from "../src/seitou/vc-auto.js";

test("tempVoiceChannelName: 「<名前>のVC」を作り、空白を整える", () => {
  assert.equal(tempVoiceChannelName("たろう"), "たろうのVC");
  assert.equal(tempVoiceChannelName("  たろ う  "), "たろ うのVC");
  assert.equal(tempVoiceChannelName(""), "専用VC");
  assert.equal(tempVoiceChannelName("   "), "専用VC");
});

test("tempVoiceChannelName: 名前は80字で切り詰める", () => {
  const name = tempVoiceChannelName("あ".repeat(100));
  assert.equal(name, `${"あ".repeat(80)}のVC`);
});

test("toKanjiNumeral: 1〜9 は大字の一文字", () => {
  assert.equal(toKanjiNumeral(1), "壱");
  assert.equal(toKanjiNumeral(2), "弐");
  assert.equal(toKanjiNumeral(3), "参");
  assert.equal(toKanjiNumeral(4), "肆");
  assert.equal(toKanjiNumeral(5), "伍");
  assert.equal(toKanjiNumeral(6), "陸");
  assert.equal(toKanjiNumeral(7), "漆");
  assert.equal(toKanjiNumeral(8), "捌");
  assert.equal(toKanjiNumeral(9), "玖");
});

test("toKanjiNumeral: 拾・百・千の位は 1 のときに数字を省く", () => {
  assert.equal(toKanjiNumeral(10), "拾");
  assert.equal(toKanjiNumeral(11), "拾壱");
  assert.equal(toKanjiNumeral(19), "拾玖");
  assert.equal(toKanjiNumeral(20), "弐拾");
  assert.equal(toKanjiNumeral(99), "玖拾玖");
  assert.equal(toKanjiNumeral(100), "百");
  assert.equal(toKanjiNumeral(101), "百壱");
  assert.equal(toKanjiNumeral(110), "百拾");
  assert.equal(toKanjiNumeral(111), "百拾壱");
  assert.equal(toKanjiNumeral(1000), "千");
  assert.equal(toKanjiNumeral(2026), "弐千弐拾陸");
  assert.equal(toKanjiNumeral(10000), "万");
  assert.equal(toKanjiNumeral(10001), "万壱");
});

test("toKanjiNumeral: 正の整数でない値はそのまま文字列化する", () => {
  assert.equal(toKanjiNumeral(0), "0");
  assert.equal(toKanjiNumeral(-3), "-3");
  assert.equal(toKanjiNumeral(1.5), "1.5");
});

test("deriveBanquetBaseName: 「〇〇の門」から「〇〇の宴」を導く", () => {
  assert.equal(deriveBanquetBaseName("交流の門"), "交流の宴");
  assert.equal(deriveBanquetBaseName("の門"), null);
  assert.equal(deriveBanquetBaseName("交流の間"), null);
  assert.equal(deriveBanquetBaseName("交流の門前"), null);
  assert.equal(deriveBanquetBaseName(""), null);
});

test("numberedVoiceChannelName: ベース名と漢数字を「・」でつなぐ", () => {
  assert.equal(numberedVoiceChannelName("交流の宴", 1), "交流の宴・壱");
  assert.equal(numberedVoiceChannelName("交流の宴", 12), "交流の宴・拾弐");
});

test("takeNextVcNumber: 初回は壱、以後は単調増加する", () => {
  let counters: VcAutoCounters = {};
  const first = takeNextVcNumber(counters, "lobby-a");
  assert.equal(first.number, 1);
  counters = first.counters;
  const second = takeNextVcNumber(counters, "lobby-a");
  assert.equal(second.number, 2);
  // 別のロビーは独立に数える。
  const other = takeNextVcNumber(second.counters, "lobby-b");
  assert.equal(other.number, 1);
  assert.equal(other.counters["lobby-a"], 2);
});

test("takeNextVcNumber: 保存と読み戻し（再起動）をまたいでも巻き戻らない", () => {
  let counters: VcAutoCounters = {};
  counters = takeNextVcNumber(counters, "lobby-a").counters;
  counters = takeNextVcNumber(counters, "lobby-a").counters;
  counters = takeNextVcNumber(counters, "lobby-a").counters;
  // 設定は JSON で永続化される。再起動後の読み戻しを再現する。
  const restored = JSON.parse(JSON.stringify(counters)) as VcAutoCounters;
  const next = takeNextVcNumber(restored, "lobby-a");
  assert.equal(next.number, 4);
});

test("takeNextVcNumber: 壊れた保存値は 0 として扱い、壱から始める", () => {
  const broken = { "lobby-a": "参" } as unknown as VcAutoCounters;
  assert.equal(takeNextVcNumber(broken, "lobby-a").number, 1);
  assert.equal(takeNextVcNumber({ "lobby-a": -5 }, "lobby-a").number, 1);
  assert.equal(takeNextVcNumber({ "lobby-a": 2.5 }, "lobby-a").number, 1);
});
