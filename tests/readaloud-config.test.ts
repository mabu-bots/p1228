// ==========================================
// 読み上げ設定・辞書コマンド基盤のテスト
// ==========================================
// /config /guild-config /dictionary の裏側（サービス層の
// 設定更新・リセット、辞書の追加・削除・一覧、話者一覧）を、
// インメモリ DB とフェイク合成器で検証する。
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db/index.js";
import type { AudioSynthesizer } from "../src/readaloud/engine.js";
import { ReadAloudVoiceService } from "../src/readaloud/service.js";

function makeService(): ReadAloudVoiceService {
  const store = openDatabase({ path: ":memory:" });
  const synthesizer = {
    synthesize: async () => Buffer.alloc(0),
    listSpeakers: async () => [
      { id: 3, character: "ずんだもん", style: "ノーマル" },
      { id: 1, character: "ずんだもん", style: "あまあま" },
    ],
  } as unknown as AudioSynthesizer;
  return new ReadAloudVoiceService({
    botId: "read_aloud_a",
    store,
    synthesizer,
    transcriber: null,
  });
}

test("settings default to disabled with speaker 1", () => {
  const service = makeService();
  const settings = service.resolvedSettings("g1", "u1");
  assert.deepEqual(settings, { enabled: false, speed: 1.0, volume: 1.0, speaker_id: 1 });
});

test("user settings update merges over resolved values and persists", () => {
  const service = makeService();
  const next = service.updateSettings({
    scope: "user",
    guildId: "g1",
    userId: "u1",
    actor: "u1",
    patch: { enabled: true, speaker_id: 3 },
  });
  assert.equal(next.enabled, true);
  assert.equal(next.speaker_id, 3);
  assert.equal(next.speed, 1.0);
  // 別ユーザーの解決には影響しない
  assert.equal(service.resolvedSettings("g1", "u2").enabled, false);
  assert.equal(service.resolvedSettings("g1", "u1").speaker_id, 3);
});

test("guild settings act as the base for user resolution", () => {
  const service = makeService();
  service.updateSettings({
    scope: "guild",
    guildId: "g1",
    userId: "admin",
    actor: "admin",
    patch: { enabled: true, speed: 1.4 },
  });
  const resolved = service.resolvedSettings("g1", "u1");
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.speed, 1.4);
});

test("invalid speed is rejected by the DB layer", () => {
  const service = makeService();
  assert.throws(
    () =>
      service.updateSettings({
        scope: "user",
        guildId: "g1",
        userId: "u1",
        actor: "u1",
        patch: { speed: 3.0 },
      }),
    /speed must be between 0.5 and 2.0/,
  );
});

test("reset removes the scope settings and reports whether a row existed", () => {
  const service = makeService();
  assert.equal(
    service.resetSettings({ scope: "user", guildId: "g1", userId: "u1", actor: "u1" }),
    false,
  );
  service.updateSettings({
    scope: "user",
    guildId: "g1",
    userId: "u1",
    actor: "u1",
    patch: { enabled: true },
  });
  assert.equal(
    service.resetSettings({ scope: "user", guildId: "g1", userId: "u1", actor: "u1" }),
    true,
  );
  assert.equal(service.resolvedSettings("g1", "u1").enabled, false);
});

test("dictionary add, list and remove round-trip per scope", () => {
  const service = makeService();
  service.addDictionaryEntry({
    scope: "user",
    guildId: "g1",
    userId: "u1",
    word: "星燈",
    reading: "あかり",
    actor: "u1",
  });
  service.addDictionaryEntry({
    scope: "guild",
    guildId: "g1",
    userId: "u1",
    word: "言ノ葉",
    reading: "ことのは",
    actor: "u1",
  });
  assert.deepEqual(
    service
      .listDictionaryEntries({ scope: "user", guildId: "g1", userId: "u1" })
      .map((e) => e.word),
    ["星燈"],
  );
  assert.deepEqual(
    service
      .listDictionaryEntries({ scope: "guild", guildId: "g1", userId: "u1" })
      .map((e) => e.word),
    ["言ノ葉"],
  );
  assert.equal(
    service.removeDictionaryEntry({ scope: "user", guildId: "g1", userId: "u1", word: "星燈" }),
    true,
  );
  assert.equal(
    service.removeDictionaryEntry({ scope: "user", guildId: "g1", userId: "u1", word: "星燈" }),
    false,
  );
});

test("speaker label resolves names and falls back to the id", async () => {
  const service = makeService();
  assert.equal(await service.speakerLabel(3), "ずんだもん（ノーマル） [ID: 3]");
  assert.equal(await service.speakerLabel(999), "ID: 999");
  const speakers = await service.listSpeakers();
  assert.equal(speakers.length, 2);
});
