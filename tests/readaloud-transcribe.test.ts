// ==========================================
// 🧪 文字起こしのテスト
// ==========================================
// 🧪 音声整形（WAV化・ダウンミックス）、STT クライアント、
// 受信セッションの開始・停止を、実音声なしで検証する。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  VoiceTranscriber,
  WhisperSttEngine,
  downmixStereo48kToMono16k,
  encodeWavPcm16Mono,
} from "../src/readaloud/transcribe.js";
import { resolveReadAloudSettings } from "../src/readaloud/settings.js";

test("encodeWavPcm16Mono: ヘッダとデータ長が正しい", () => {
  const samples = new Int16Array([0, 1000, -1000, 32767]);
  const wav = encodeWavPcm16Mono(samples, 16000);
  assert.equal(wav.length, 44 + 8);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readInt16LE(44 + 2), 1000);
  assert.equal(wav.readInt16LE(44 + 6), 32767);
});

test("downmixStereo48kToMono16k: ステレオ平均と3分の1への間引き", () => {
  // 6フレーム（48k）→ 2サンプル（16k）
  const pcm = Buffer.alloc(6 * 4);
  const frames: Array<[number, number]> = [
    [300, 100],
    [300, 100],
    [300, 100],
    [-600, -200],
    [-600, -200],
    [-600, -200],
  ];
  frames.forEach(([l, r], i) => {
    pcm.writeInt16LE(l, i * 4);
    pcm.writeInt16LE(r, i * 4 + 2);
  });
  const out = downmixStereo48kToMono16k(pcm);
  assert.equal(out.length, 2);
  assert.equal(out[0], 200);
  assert.equal(out[1], -400);
});

test("WhisperSttEngine: /inference へ送り text を返す", async () => {
  let requestedUrl = "";
  let requestedBody: unknown = null;
  const engine = new WhisperSttEngine({
    baseUrl: "http://127.0.0.1:8081/",
    fetchFn: async (url, init) => {
      requestedUrl = String(url);
      requestedBody = init?.body;
      return new Response(JSON.stringify({ text: " こんにちは " }), { status: 200 });
    },
  });
  const text = await engine.transcribe(Buffer.from([1, 2, 3]));
  assert.equal(text, "こんにちは");
  assert.equal(requestedUrl, "http://127.0.0.1:8081/inference");
  assert.ok(requestedBody instanceof FormData);
  assert.equal((requestedBody as FormData).get("language"), "ja");
  assert.equal((requestedBody as FormData).get("response_format"), "json");
});

test("WhisperSttEngine: エラー応答は例外にする", async () => {
  const engine = new WhisperSttEngine({
    baseUrl: "http://127.0.0.1:8081",
    fetchFn: async () => new Response("ng", { status: 500 }),
  });
  await assert.rejects(() => engine.transcribe(Buffer.from([0])), /500/);
});

test("設定解決: 文字起こし項目が Guild スコープから合成される", () => {
  const source = {
    getReadAloudSettings(scope: string, scopeId: string) {
      if (scope === "guild" && scopeId === "g1") {
        return {
          settingsJson: JSON.stringify({
            enabled: true,
            speed: 1,
            volume: 1,
            speaker_id: 1,
            transcribe_enabled: true,
            transcribe_channel_id: "tc1",
          }),
          revision: 3,
        };
      }
      return { settingsJson: "{}", revision: 0 };
    },
  };
  const resolved = resolveReadAloudSettings(source, "g1");
  assert.equal(resolved.settings.transcribe_enabled, true);
  assert.equal(resolved.settings.transcribe_channel_id, "tc1");
});

test("VoiceTranscriber: start/stop と Bot 発言の除外", () => {
  const speaking = new EventEmitter();
  let subscribeCalls = 0;
  const fakeConnection = {
    receiver: {
      speaking,
      subscribe: () => {
        subscribeCalls++;
        throw new Error("not reached in this test");
      },
    },
  };
  const transcriber = new VoiceTranscriber({
    botId: "read_aloud_a",
    engine: { transcribe: async () => "テキスト" },
    displayName: () => "誰か",
    isBotUser: (_guildId, userId) => userId === "bot-user",
    post: async () => undefined,
  });
  assert.equal(transcriber.isActive("g1"), false);
  transcriber.start("g1", fakeConnection as never, "tc1");
  assert.equal(transcriber.isActive("g1"), true);
  assert.equal(transcriber.channelId("g1"), "tc1");
  speaking.emit("start", "bot-user");
  assert.equal(subscribeCalls, 0);
  transcriber.stop("g1");
  assert.equal(transcriber.isActive("g1"), false);
  speaking.emit("start", "someone");
  assert.equal(subscribeCalls, 0);
});
