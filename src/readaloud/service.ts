// ==========================================
// 読み上げ音声サービス（セッション・再生）
// ==========================================
// Guild ごとの Voice セッションを保持し、/join /leave /say と
// メッセージ自動読み上げを担う（旧 Worker の ReadAloudVoiceService
// の再実装。旧構成の Gateway 中継アダプタは廃止し、discord.js の
// voiceAdapterCreator で直接接続する）。
// 設定解決・辞書・キュー・合成は専用モジュールへ分離してあり、
// ここは Discord の音声接続と再生の調停に専念する。
//
// 実音声の再生（DAVE / UDP / Opus の実地確認）は現行本番でも
// 未検証の領域（DESIGN §6-3）。ここではコードとして再生可能な
// 形にするところまでを到達点とする。

import { Readable } from "node:stream";
import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  StreamType,
  type AudioPlayer,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from "@discordjs/voice";
import type { BotId } from "../config.js";
import type { DictionaryEntry, Store } from "../db/index.js";
import { ABUSE_POINTS } from "../seitou/abuse.js";
import { decidePremium, premiumDayKey } from "../seitou/premium.js";
import { logger } from "../logger.js";
import { applyDictionary, resolveDictionary } from "./dictionary.js";
import type { AudioSynthesizer, SpeakerStyle } from "./engine.js";
import { SpeechQueue, type SpeechQueueItem } from "./queue.js";
import { resolveReadAloudSettings, type ReadAloudSettings } from "./settings.js";
import type { VoiceTranscriber } from "./transcribe.js";

// ------------------------------------------
// セッションと依存
// ------------------------------------------

interface GuildVoiceSession {
  // @discordjs/voice の接続
  connection: VoiceConnection;
  // 再生プレイヤー
  player: AudioPlayer;
  // 接続先チャンネル ID
  channelId: string;
  // この Guild の読み上げキュー
  queue: SpeechQueue;
  // 音声受信が可能な接続か（selfDeaf=false で接続したか）
  receiveAudio: boolean;
}

export interface ReadAloudServiceDeps {
  // Bot の識別子（ログ用。read_aloud_a / read_aloud_b）
  botId: BotId;
  // DB 層（設定・辞書の読み取り）
  store: Store;
  // キャッシュつき合成
  synthesizer: AudioSynthesizer;
  // 文字起こし（エンジン未設定なら null）
  transcriber: VoiceTranscriber | null;
  // 高コスト機能の許可ギルド ID 一覧（未信頼ギルド用）
  premiumGuildIds?: readonly string[];
  // クォータ超過後の連打を記録したときの通知先（信頼判断レポート用）
  onQuotaSpam?: (guildId: string, userId: string) => Promise<void>;
}

// /say の本文上限はコマンド定義側（1,000字）で担保するが、
// 自動読み上げの本文はここで旧実装と同じ5,000字に丸める。
const MAX_SPEECH_CHARS = 5_000;

// ------------------------------------------
// サービス本体
// ------------------------------------------

export class ReadAloudVoiceService {
  private readonly sessions = new Map<string, GuildVoiceSession>();
  // 話者一覧のキャッシュ（エンジンへの問い合わせを抑える）
  private speakersCache: { speakers: SpeakerStyle[]; fetchedAt: number } | null = null;

  constructor(private readonly deps: ReadAloudServiceDeps) {}

  // そのギルドが信頼済みかどうか（指紋付与の判定用）。
  isTrustedGuild(guildId: string): boolean {
    return this.deps.store.isTrustedGuild(guildId);
  }

  // ------------------------------------------
  // 設定・辞書・話者（コマンド層からの操作）
  // ------------------------------------------

  // 合成済みの設定を返す（表示用）。
  resolvedSettings(guildId: string, userId?: string): ReadAloudSettings {
    return resolveReadAloudSettings(this.deps.store, guildId, userId).settings;
  }

  // スコープの設定を更新する。未指定の項目はそのスコープで解決した
  // 現在値（global→guild→user 合成）を引き継ぎ、完全な設定として
  // 保存する（DB 層が範囲検証と監査ログを行う）。
  updateSettings(args: {
    scope: "guild" | "user";
    guildId: string;
    userId: string;
    actor: string;
    patch: Partial<ReadAloudSettings>;
  }): ReadAloudSettings {
    const scopeId = args.scope === "guild" ? args.guildId : args.userId;
    const base = this.resolvedSettings(
      args.guildId,
      args.scope === "user" ? args.userId : undefined,
    );
    const next: ReadAloudSettings = { ...base, ...args.patch };
    this.deps.store.putReadAloudSettings(args.scope, scopeId, JSON.stringify(next), args.actor);
    return next;
  }

  // スコープの設定行を削除し、既定値（と上位スコープ）へ戻す。
  resetSettings(args: {
    scope: "guild" | "user";
    guildId: string;
    userId: string;
    actor: string;
  }): boolean {
    const scopeId = args.scope === "guild" ? args.guildId : args.userId;
    return this.deps.store.deleteReadAloudSettings(args.scope, scopeId, args.actor);
  }

  // 辞書エントリを追加・更新する（DB 層が検証と監査ログを行う）。
  addDictionaryEntry(args: {
    scope: "guild" | "user";
    guildId: string;
    userId: string;
    word: string;
    reading: string;
    actor: string;
  }): void {
    const scopeId = args.scope === "guild" ? args.guildId : args.userId;
    this.deps.store.putDictionaryEntry({
      scope: args.scope,
      scopeId,
      word: args.word,
      reading: args.reading,
      actor: args.actor,
    });
  }

  // 辞書エントリを削除する。削除前の有無を返す。
  removeDictionaryEntry(args: {
    scope: "guild" | "user";
    guildId: string;
    userId: string;
    word: string;
  }): boolean {
    const scopeId = args.scope === "guild" ? args.guildId : args.userId;
    const before = this.deps.store.listDictionaryEntries(args.scope, scopeId);
    if (!before.some((entry) => entry.word === args.word)) return false;
    this.deps.store.deleteDictionaryEntry(args.scope, scopeId, args.word);
    return true;
  }

  // スコープの辞書エントリ一覧を返す。
  listDictionaryEntries(args: {
    scope: "guild" | "user";
    guildId: string;
    userId: string;
  }): DictionaryEntry[] {
    const scopeId = args.scope === "guild" ? args.guildId : args.userId;
    return this.deps.store.listDictionaryEntries(args.scope, scopeId);
  }

  // 話者一覧（10分キャッシュ）。エンジン停止時は例外にする。
  async listSpeakers(): Promise<SpeakerStyle[]> {
    const now = Date.now();
    if (this.speakersCache && now - this.speakersCache.fetchedAt < 10 * 60_000) {
      return this.speakersCache.speakers;
    }
    const speakers = await this.deps.synthesizer.listSpeakers();
    this.speakersCache = { speakers, fetchedAt: now };
    return speakers;
  }

  // 話者 ID から表示名を作る（一覧に無ければ ID のみ）。
  async speakerLabel(speakerId: number): Promise<string> {
    try {
      const speakers = await this.listSpeakers();
      const found = speakers.find((speaker) => speaker.id === speakerId);
      if (found) return `${found.character}（${found.style}） [ID: ${speakerId}]`;
    } catch {
      // エンジン停止時は ID 表示に落とす。
    }
    return `ID: ${speakerId}`;
  }

  // ------------------------------------------
  // 接続・退出
  // ------------------------------------------

  // 指定チャンネルへ接続する。既存セッションがあれば先に退出する
  // （旧実装と同じ）。Ready までの待機はイベントループを塞がない
  // よう非同期で行い、タイムアウトしたらセッションを破棄する。
  async join(
    guildId: string,
    channelId: string,
    adapterCreator: DiscordGatewayAdapterCreator,
    options?: { receiveAudio?: boolean },
  ): Promise<void> {
    if (!guildId || !channelId) throw new Error("guild_id and channel_id are required");
    await this.leave(guildId);
    // 文字起こしが有効な Guild では、最初から受信可能な形で
    // 接続する（selfDeaf=true では音声を受信できないため）。
    const receiveAudio = options?.receiveAudio ?? this.transcriptionConfig(guildId).enabled;
    const connection = joinVoiceChannel({
      guildId,
      channelId,
      adapterCreator,
      selfDeaf: !receiveAudio,
      selfMute: false,
      // @discordjs/voice の DAVE 暗号化は既定で有効。無効にしないこと。
    });
    const player = createAudioPlayer();
    connection.subscribe(player);
    const session: GuildVoiceSession = {
      connection,
      player,
      channelId,
      receiveAudio,
      queue: new SpeechQueue({
        processItem: (item) => this.playItem(guildId, session, item),
        onItemError: (error) =>
          logger.error("audio_item_failed", {
            bot_id: this.deps.botId,
            guild_id: guildId,
            error: error instanceof Error ? error.message : String(error),
          }),
        isActive: () =>
          this.sessions.get(guildId) === session &&
          connection.state.status !== VoiceConnectionStatus.Destroyed,
      }),
    };
    this.sessions.set(guildId, session);
    connection.on("stateChange", (_oldState, newState) => {
      if (newState.status === VoiceConnectionStatus.Destroyed) {
        if (this.sessions.get(guildId) === session) this.sessions.delete(guildId);
        this.deps.transcriber?.stop(guildId);
        logger.info("voice_connection_destroyed", { bot_id: this.deps.botId, guild_id: guildId });
      }
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      // 一時的な切断は再接続を試み、失敗したら破棄する
      // （@discordjs/voice の標準的な回復手順）。
      void (async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          if (this.sessions.get(guildId) === session) connection.destroy();
        }
      })();
    });
    connection.on("error", (error) =>
      logger.error("voice_connection_error", { guild_id: guildId, error: error.message }),
    );
    player.on("error", (error) =>
      logger.error("audio_player_error", { guild_id: guildId, error: error.message }),
    );
    logger.info("voice_join_requested", {
      bot_id: this.deps.botId,
      guild_id: guildId,
      channel_id: channelId,
    });
    void entersState(connection, VoiceConnectionStatus.Ready, 25_000)
      .then(() => {
        logger.info("voice_connected", {
          bot_id: this.deps.botId,
          guild_id: guildId,
          channel_id: channelId,
        });
        // 文字起こしが有効な Guild では接続のたびに受信を再開する。
        const transcription = this.transcriptionConfig(guildId);
        if (transcription.enabled && transcription.channelId && session.receiveAudio) {
          this.deps.transcriber?.start(guildId, connection, transcription.channelId);
        }
      })
      .catch((error: unknown) => {
        logger.error("voice_connection_timeout", {
          bot_id: this.deps.botId,
          guild_id: guildId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (this.sessions.get(guildId) === session) {
          this.sessions.delete(guildId);
          connection.destroy();
        }
      });
  }

  // 退出する。セッションが無ければ何もしない（旧実装と同じ）。
  async leave(guildId: string): Promise<void> {
    const session = this.sessions.get(guildId);
    if (!session) return;
    this.deps.transcriber?.stop(guildId);
    this.sessions.delete(guildId);
    session.queue.clear();
    session.player.stop(true);
    session.connection.destroy();
    logger.info("voice_left", { bot_id: this.deps.botId, guild_id: guildId });
  }

  // 接続中かどうか（Ready 状態のみ true。旧実装と同じ）。
  isConnected(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    return session?.connection.state.status === VoiceConnectionStatus.Ready;
  }

  // 接続中チャンネルの ID（無ければ null）。自動退出の判定用。
  sessionChannelId(guildId: string): string | null {
    return this.sessions.get(guildId)?.channelId ?? null;
  }

  // Bot だけになったら退出する。イベント層が数えた「Bot 以外の
  // 人数」が 0 のときに呼ぶ想定。
  // 旧 Worker には無かった挙動で、放置された接続を残さないために
  // 再実装で追加した（パリティ差異として記録する）。
  async leaveIfAlone(guildId: string, nonBotMemberCount: number): Promise<void> {
    if (nonBotMemberCount > 0) return;
    if (!this.sessions.has(guildId)) return;
    logger.info("voice_auto_leave_alone", { bot_id: this.deps.botId, guild_id: guildId });
    await this.leave(guildId);
  }

  // ------------------------------------------
  // 読み上げ
  // ------------------------------------------

  // 文章をキューへ追加する。未接続・空文・上限は例外にする
  // （文言は旧実装と一致させてある）。
  // 未信頼ギルドの読み上げ隔離を判定する。使えなければ理由文を
  // 返す。信頼済みギルドでは判定自体を行わない。
  // recordSpam が true でクォータ超過のときは quota_spam を記録
  // してレポート通知を呼ぶ（/say の入口用。自動読み上げは毎
  // メッセージで膨らまないよう記録しない）。
  private premiumBlockReason(
    guildId: string,
    userId: string | undefined,
    charCount: number,
    recordSpam: boolean,
  ): string | null {
    if (this.deps.store.isTrustedGuild(guildId)) return null;
    const day = premiumDayKey(new Date());
    const used = this.deps.store.getPremiumUsage(guildId, day, "readaloud");
    const decision = decidePremium({
      guildId,
      allowedGuilds: this.deps.premiumGuildIds ?? [],
      usedToday: used,
      amount: charCount,
      kind: "readaloud",
    });
    if (decision.allowed) return null;
    if (decision.reason === "not_allowlisted") {
      return "未信頼ギルドでは読み上げはこのサーバーで有効化されていません。";
    }
    if (recordSpam && userId) {
      this.deps.store.addAbuseScore(guildId, userId, ABUSE_POINTS.quota_spam);
      if (this.deps.onQuotaSpam) {
        void this.deps.onQuotaSpam(guildId, userId).catch(() => {
          // レポート送信の失敗で読み上げ処理は止めない。
        });
      }
    }
    return "本日の読み上げ利用上限（文字数）に達しました。明日以降に再度お試しください。";
  }

  async speak(
    guildId: string,
    rawText: string,
    userId?: string,
    settingsOverride?: Partial<ReadAloudSettings>,
  ): Promise<void> {
    const session = this.sessions.get(guildId);
    if (!session) throw new Error("BOT is not connected to a voice channel. Use /join first.");
    const text = rawText.trim().slice(0, MAX_SPEECH_CHARS);
    if (!text) throw new Error("読み上げる文章が空です。");
    // 未信頼ギルド: 許可リストと日次クォータ（文字数）を入口で判定する。
    const blocked = this.premiumBlockReason(guildId, userId, text.length, true);
    if (blocked) throw new Error(blocked);
    if (!this.deps.store.isTrustedGuild(guildId)) {
      this.deps.store.addPremiumUsage(guildId, premiumDayKey(new Date()), "readaloud", text.length);
    }
    const item: SpeechQueueItem = {
      text,
      ...(userId ? { userId } : {}),
      ...(settingsOverride ? { settingsOverride } : {}),
    };
    session.queue.enqueue(item);
  }

  // メッセージの自動読み上げ判定。接続中かつ設定で有効な場合のみ
  // キューへ積む（旧実装の maybeReadMessage と同じ）。
  async maybeReadMessage(guildId: string, userId: string | undefined, text: string): Promise<void> {
    if (!guildId || !text.trim() || !this.sessions.has(guildId)) return;
    const snapshot = resolveReadAloudSettings(this.deps.store, guildId, userId);
    if (!snapshot.settings.enabled) return;
    // 未信頼ギルド: 隔離対象のギルドでは自動読み上げを静かに止める
    // （スコア記録はしない。speak 側の記録は /say 入口用）。
    if (this.premiumBlockReason(guildId, userId, text.trim().length, false) !== null) return;
    await this.speak(guildId, text, userId);
  }

  // ------------------------------------------
  // 文字起こし
  // ------------------------------------------

  // Guild スコープに保存された文字起こし設定を返す。
  transcriptionConfig(guildId: string): { enabled: boolean; channelId: string | null } {
    const settings = resolveReadAloudSettings(this.deps.store, guildId).settings;
    return {
      enabled: settings.transcribe_enabled === true,
      channelId: settings.transcribe_channel_id ?? null,
    };
  }

  // 文字起こしを開始する。未接続なら呼び出し側で接続してから
  // 呼ぶ前提。受信不可の接続（selfDeaf）で接続中なら、同じ
  // チャンネルへ受信可能な形で接続し直す。
  async startTranscription(args: {
    guildId: string;
    textChannelId: string;
    actor: string;
    adapterCreator: DiscordGatewayAdapterCreator;
  }): Promise<void> {
    if (!this.deps.transcriber) {
      throw new Error("文字起こしエンジンが未設定です（P1228_STT_BASE_URL を設定してください）");
    }
    const session = this.sessions.get(args.guildId);
    if (!session) {
      throw new Error("BOT is not connected to a voice channel. Use /join first.");
    }
    this.updateSettings({
      scope: "guild",
      guildId: args.guildId,
      userId: args.actor,
      actor: args.actor,
      patch: { transcribe_enabled: true, transcribe_channel_id: args.textChannelId },
    });
    if (!session.receiveAudio) {
      await this.join(args.guildId, session.channelId, args.adapterCreator, { receiveAudio: true });
      // join 側の Ready ハンドラが設定を見て受信を開始する。
      return;
    }
    this.deps.transcriber.start(args.guildId, session.connection, args.textChannelId);
  }

  // 文字起こしを停止する（設定も無効化する）。
  stopTranscription(guildId: string, actor: string): void {
    this.deps.transcriber?.stop(guildId);
    this.updateSettings({
      scope: "guild",
      guildId,
      userId: actor,
      actor,
      patch: { transcribe_enabled: false },
    });
  }

  // 現在の文字起こし状態（コマンドの status 表示用）。
  transcriptionActive(guildId: string): boolean {
    return this.deps.transcriber?.isActive(guildId) ?? false;
  }

  // ------------------------------------------
  // 再生（キューからの呼び出し）
  // ------------------------------------------

  // 1件を合成して再生し、終了まで待つ。設定と辞書はこの時点で
  // 読み直し、revision をキャッシュキーへ合成する（旧実装と同じ）。
  private async playItem(
    guildId: string,
    session: GuildVoiceSession,
    item: SpeechQueueItem,
  ): Promise<void> {
    await entersState(session.connection, VoiceConnectionStatus.Ready, 25_000);
    const settingsSnapshot = resolveReadAloudSettings(this.deps.store, guildId, item.userId);
    const dictionary = resolveDictionary(this.deps.store, guildId, item.userId);
    const settings = settingsSnapshot.settings;
    const audio = await this.deps.synthesizer.synthesize({
      text: applyDictionary(item.text, dictionary.entries),
      speakerId: item.settingsOverride?.speaker_id ?? settings.speaker_id,
      speed: item.settingsOverride?.speed ?? settings.speed,
      volume: item.settingsOverride?.volume ?? settings.volume,
      cacheRevision: `${settingsSnapshot.revision}:${dictionary.revision}`,
    });
    const resource = createAudioResource(Readable.from(audio), { inputType: StreamType.Arbitrary });
    session.player.play(resource);
    await entersState(session.player, AudioPlayerStatus.Playing, 30_000);
    await entersState(session.player, AudioPlayerStatus.Idle, 10 * 60_000);
    logger.info("audio_playback_completed", {
      bot_id: this.deps.botId,
      guild_id: guildId,
      queue_remaining: session.queue.size,
    });
  }
}
