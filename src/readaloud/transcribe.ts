// ==========================================
// 🗣️ 文字起こし（VC の発言 → テキスト化）
// ==========================================
// 🗣️ 読み上げ Bot が接続中の VC で、発言者ごとの音声を受信して
// STT エンジン（whisper.cpp server 互換 API）へ送り、結果を
// 指定テキストチャンネルへ投稿する。
//
// 📌 受信には selfDeaf=false の接続が要る（service 側で再接続を
// 調停する）。発話の区切りは @discordjs/voice の AfterSilence
// （1.2秒の無音）で判定する。Bot の発言と短すぎる音声は対象外。
//
// ⚠️ 実音声の受信（DAVE / UDP）は読み上げ再生と同じく実地未検証
// の領域。ここではコードと単体テストで検証可能な形までを担う。

import { EndBehaviorType, type VoiceConnection } from "@discordjs/voice";
import prism from "prism-media";
import { logger } from "../logger.js";

// ------------------------------------------
// 🎛️ 音声整形（純粋関数）
// ------------------------------------------

// 🎛️ 16bit PCM（モノラル）を WAV コンテナへ包む。
export function encodeWavPcm16Mono(samples: Int16Array, sampleRate: number): Buffer {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    buffer.writeInt16LE(samples[i]!, 44 + i * 2);
  }
  return buffer;
}

// 🎛️ Discord から届く 48kHz ステレオ PCM（s16le）を、whisper が
// 期待する 16kHz モノラルへ変換する。ステレオは平均で畳み、
// 48k→16k は3サンプル平均で間引く（簡易ローパスを兼ねる）。
export function downmixStereo48kToMono16k(pcm: Buffer): Int16Array {
  const frames = Math.floor(pcm.length / 4);
  const mono48 = new Int32Array(frames);
  for (let i = 0; i < frames; i++) {
    const left = pcm.readInt16LE(i * 4);
    const right = pcm.readInt16LE(i * 4 + 2);
    mono48[i] = Math.round((left + right) / 2);
  }
  const outLength = Math.floor(frames / 3);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const sum = mono48[i * 3]! + mono48[i * 3 + 1]! + mono48[i * 3 + 2]!;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(sum / 3)));
  }
  return out;
}

// ------------------------------------------
// 🧠 STT エンジン
// ------------------------------------------

export interface SttEngine {
  transcribe(wav: Buffer): Promise<string>;
}

// 🧠 whisper.cpp server（/inference）互換の STT クライアント。
export class WhisperSttEngine implements SttEngine {
  private readonly baseUrl: string;
  private readonly language: string;
  private readonly fetchFn: typeof fetch;

  constructor(args: { baseUrl: string; language?: string; fetchFn?: typeof fetch }) {
    this.baseUrl = args.baseUrl.replace(/\/+$/, "");
    this.language = args.language ?? "ja";
    this.fetchFn = args.fetchFn ?? fetch;
  }

  async transcribe(wav: Buffer): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
    form.append("response_format", "json");
    form.append("language", this.language);
    const response = await this.fetchFn(`${this.baseUrl}/inference`, {
      method: "POST",
      body: form,
    });
    if (!response.ok) {
      throw new Error(`STT エンジンが ${response.status} を返しました`);
    }
    const data = (await response.json()) as { text?: unknown };
    return typeof data.text === "string" ? data.text.trim() : "";
  }
}

// ------------------------------------------
// 🗣️ 発話受信と投稿
// ------------------------------------------

export interface VoiceTranscriberDeps {
  // 🤖 Bot の識別子（ログ用）
  botId: string;
  // 🧠 STT エンジン
  engine: SttEngine;
  // 👤 発言者の表示名解決（取得できなければ null）
  displayName: (guildId: string, userId: string) => string | null;
  // 🤖 Bot ユーザーかどうか（自分の読み上げ音声を拾わないため）
  isBotUser: (guildId: string, userId: string) => boolean;
  // 📮 投稿先へ送る
  post: (guildId: string, channelId: string, content: string) => Promise<void>;
}

interface ActiveTranscription {
  connection: VoiceConnection;
  channelId: string;
  onSpeakingStart: (userId: string) => void;
  inFlight: Set<string>;
}

// 🔊 発話の最小長（これ未満はノイズとして捨てる。48kHz ステレオ
// s16le = 1秒あたり 192,000 バイト）。
const MIN_PCM_BYTES = 57_600; // 約0.3秒
// 🔊 発話の最大長（2分で打ち切る）。
const MAX_PCM_BYTES = 192_000 * 120;

export class VoiceTranscriber {
  private readonly active = new Map<string, ActiveTranscription>();

  constructor(private readonly deps: VoiceTranscriberDeps) {}

  isActive(guildId: string): boolean {
    return this.active.has(guildId);
  }

  channelId(guildId: string): string | null {
    return this.active.get(guildId)?.channelId ?? null;
  }

  // 🗣️ 文字起こしを開始する。既に開始済みなら投稿先だけ更新する。
  start(guildId: string, connection: VoiceConnection, channelId: string): void {
    const existing = this.active.get(guildId);
    if (existing && existing.connection === connection) {
      existing.channelId = channelId;
      return;
    }
    this.stop(guildId);
    const entry: ActiveTranscription = {
      connection,
      channelId,
      inFlight: new Set<string>(),
      onSpeakingStart: (userId: string) => {
        this.handleSpeakingStart(guildId, userId);
      },
    };
    this.active.set(guildId, entry);
    connection.receiver.speaking.on("start", entry.onSpeakingStart);
    logger.info("transcription_started", {
      bot_id: this.deps.botId,
      guild_id: guildId,
      channel_id: channelId,
    });
  }

  // 🗣️ 文字起こしを停止する。
  stop(guildId: string): void {
    const entry = this.active.get(guildId);
    if (!entry) return;
    this.active.delete(guildId);
    entry.connection.receiver.speaking.off("start", entry.onSpeakingStart);
    logger.info("transcription_stopped", { bot_id: this.deps.botId, guild_id: guildId });
  }

  // 🗣️ 発話開始: その発言者の音声ストリームを購読し、無音で
  // 区切れたら文字起こしして投稿する。
  private handleSpeakingStart(guildId: string, userId: string): void {
    const entry = this.active.get(guildId);
    if (!entry) return;
    if (entry.inFlight.has(userId)) return;
    if (this.deps.isBotUser(guildId, userId)) return;
    entry.inFlight.add(userId);

    const opusStream = entry.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 1200 },
    });
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overflow = false;
    decoder.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PCM_BYTES) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    const finish = (failed: boolean) => {
      entry.inFlight.delete(userId);
      if (failed || overflow || totalBytes < MIN_PCM_BYTES) return;
      const pcm = Buffer.concat(chunks);
      void this.transcribeAndPost(guildId, entry.channelId, userId, pcm);
    };
    decoder.on("end", () => finish(false));
    decoder.on("error", (error: Error) => {
      logger.warn("transcription_decode_failed", {
        bot_id: this.deps.botId,
        guild_id: guildId,
        user_id: userId,
        error: error.message,
      });
      finish(true);
    });
    opusStream.on("error", () => {
      // 📌 発言者が退出した等でストリームが切れた場合は破棄する。
      decoder.destroy();
      entry.inFlight.delete(userId);
    });
    opusStream.pipe(decoder);
  }

  private async transcribeAndPost(
    guildId: string,
    channelId: string,
    userId: string,
    pcm: Buffer,
  ): Promise<void> {
    try {
      const wav = encodeWavPcm16Mono(downmixStereo48kToMono16k(pcm), 16000);
      const text = await this.deps.engine.transcribe(wav);
      if (!text) return;
      const name = this.deps.displayName(guildId, userId) ?? "（名前不明）";
      await this.deps.post(guildId, channelId, `🗣️ **${name}**: ${text}`);
    } catch (error) {
      logger.warn("transcription_failed", {
        bot_id: this.deps.botId,
        guild_id: guildId,
        user_id: userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
