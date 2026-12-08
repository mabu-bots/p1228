// ==========================================
// 読み上げ Bot のイベント処理
// ==========================================
// スラッシュコマンド（/join /leave /say）、メッセージ自動
// 読み上げ、Bot だけになったチャンネルからの自動退出を配線する。
// 応答文と defer → 編集の流れは旧 Worker の実装に合わせてある。
// 全スラッシュコマンドは [exec] 統一形式で記録する（DESIGN §3.4）。

import {
  Events,
  MessageFlags,
  PermissionFlagsBits,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Interaction,
} from "discord.js";
import type { BotId } from "../config.js";
import { execLog, logger } from "../logger.js";
import type { ReadAloudSettings } from "./settings.js";
import type { ReadAloudVoiceService } from "./service.js";
import { applyFingerprint } from "../seitou/reply.js";

// ------------------------------------------
// 依存
// ------------------------------------------

export interface ReadAloudDeps {
  // Bot の識別子（read_aloud_a / read_aloud_b）
  botId: BotId;
  // discord.js のクライアント
  client: Client;
  // 読み上げ音声サービス
  service: ReadAloudVoiceService;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ------------------------------------------
// イベント登録
// ------------------------------------------

export function registerReadAloudEvents(deps: ReadAloudDeps): void {
  const { client, service } = deps;

  client.on(Events.InteractionCreate, (interaction) => {
    void handleInteraction(deps, interaction).catch((error: unknown) => {
      logger.error("read_aloud_interaction_failed", {
        bot_id: deps.botId,
        error: errorMessage(error),
      });
    });
  });

  // VC 参加中ギルドの投稿を自動で読み上げる。Bot の投稿・
  // Guild 外・空本文は対象外（旧実装と同じ条件）。
  client.on(Events.MessageCreate, (message) => {
    if (message.author.bot || !message.guildId || !message.content) return;
    void service
      .maybeReadMessage(message.guildId, message.author.id, message.content)
      .catch((error: unknown) => {
        logger.warn("message_read_failed", {
          bot_id: deps.botId,
          guild_id: message.guildId ?? undefined,
          error: errorMessage(error),
        });
      });
  });

  // Bot が接続中のチャンネルから人がいなくなったら退出する。
  // 対象チャンネルに関わる状態変化のときだけ数え直す。
  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    const guildId = newState.guild.id;
    const channelId = service.sessionChannelId(guildId);
    if (!channelId) return;
    if (oldState.channelId !== channelId && newState.channelId !== channelId) return;
    const channel = newState.guild.channels.cache.get(channelId);
    if (!channel || !channel.isVoiceBased()) return;
    const nonBotMembers = channel.members.filter((member) => !member.user.bot).size;
    void service.leaveIfAlone(guildId, nonBotMembers).catch((error: unknown) => {
      logger.warn("voice_auto_leave_failed", {
        bot_id: deps.botId,
        guild_id: guildId,
        error: errorMessage(error),
      });
    });
  });
}

// ------------------------------------------
// コマンド処理
// ------------------------------------------

async function handleInteraction(deps: ReadAloudDeps, interaction: Interaction): Promise<void> {
  const { service } = deps;
  // ⌨ オートコンプリート: 話者オプションだけ実候補を返す（名前の
  // 部分一致、上位25件）。それ以外と取得失敗時は空の候補。
  if (interaction.isAutocomplete()) {
    await handleAutocomplete(service, interaction);
    return;
  }
  if (!interaction.isChatInputCommand()) return;

  const command: ChatInputCommandInteraction = interaction;
  const name = command.commandName;
  const guildId = command.guildId ?? "";
  const userId = command.user.id;

  if (name === "join") {
    const channel = command.options.getChannel("channel");
    if (!channel) {
      await command.reply({
        content: "接続先ボイスチャンネルを指定してください。",
        flags: MessageFlags.Ephemeral,
      });
      execLog(name, guildId || undefined, command.channelId, userId);
      return;
    }
    await command.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const guild = command.guild;
      if (!guild) throw new Error("guild_id and channel_id are required");
      await service.join(guildId, channel.id, guild.voiceAdapterCreator);
      await command.editReply({ content: "ボイスチャンネルへの接続要求を送信しました。" });
      execLog(name, guildId || undefined, command.channelId, userId);
    } catch (error) {
      await command.editReply({ content: `接続に失敗しました: ${errorMessage(error)}` });
      execLog(name, guildId || undefined, command.channelId, userId, error);
    }
    return;
  }

  if (name === "leave") {
    try {
      await service.leave(guildId);
      await command.reply({
        content: "ボイスチャンネルから退出しました。",
        flags: MessageFlags.Ephemeral,
      });
      execLog(name, guildId || undefined, command.channelId, userId);
    } catch (error) {
      execLog(name, guildId || undefined, command.channelId, userId, error);
      if (!command.replied && !command.deferred) {
        await command.reply({
          content: `退出に失敗しました: ${errorMessage(error)}`,
          flags: MessageFlags.Ephemeral,
        });
      }
    }
    return;
  }

  if (name === "say") {
    const text = command.options.getString("text") ?? "";
    if (!text.trim()) {
      await command.reply({
        content: "読み上げる文章を入力してください。",
        flags: MessageFlags.Ephemeral,
      });
      execLog(name, guildId || undefined, command.channelId, userId);
      return;
    }
    await command.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await service.speak(guildId, text, userId);
      await command.editReply({
        content: applyFingerprint(
          "読み上げキューに追加しました。",
          guildId || null,
          guildId !== "" && !service.isTrustedGuild(guildId),
        ),
      });
      execLog(name, guildId || undefined, command.channelId, userId);
    } catch (error) {
      await command.editReply({ content: `読み上げに失敗しました: ${errorMessage(error)}` });
      execLog(name, guildId || undefined, command.channelId, userId, error);
    }
    return;
  }

  if (name === "transcribe") {
    await handleTranscribeCommand(deps, command);
    return;
  }

  if (name === "config" || name === "guild-config") {
    await handleSettingsCommand(deps, command, name === "guild-config" ? "guild" : "user");
    return;
  }

  if (name === "dictionary") {
    await handleDictionaryCommand(deps, command);
    return;
  }

  if (name === "speakers") {
    await command.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const speakers = await service.listSpeakers();
      const lines = speakers.map(
        (speaker) => `${speaker.id}: ${speaker.character}（${speaker.style}）`,
      );
      // 2,000字制限に収まるよう分割して送る（先頭は defer の編集）。
      const chunks: string[] = [];
      let current = "使える話者一覧（ID: キャラクター（スタイル））";
      for (const line of lines) {
        if (current.length + line.length + 1 > 1900) {
          chunks.push(current);
          current = line;
        } else {
          current += `\n${line}`;
        }
      }
      chunks.push(current);
      await command.editReply({ content: chunks[0] ?? "話者が見つかりませんでした。" });
      for (const chunk of chunks.slice(1)) {
        await command.followUp({ content: chunk, flags: MessageFlags.Ephemeral });
      }
      execLog(name, guildId || undefined, command.channelId, userId);
    } catch (error) {
      await command.editReply({ content: `話者一覧の取得に失敗しました: ${errorMessage(error)}` });
      execLog(name, guildId || undefined, command.channelId, userId, error);
    }
    return;
  }

  await command.reply({
    content: `未実装のコマンドです: ${name}`,
    flags: MessageFlags.Ephemeral,
  });
  execLog(name, guildId || undefined, command.channelId, userId);
}

// ------------------------------------------
// ⌨ オートコンプリート
// ------------------------------------------

async function handleAutocomplete(
  service: ReadAloudVoiceService,
  interaction: AutocompleteInteraction,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  if (focused.name !== "speaker") {
    await interaction.respond([]);
    return;
  }
  try {
    const query = String(focused.value).toLowerCase();
    const speakers = await service.listSpeakers();
    const choices = speakers
      .filter(
        (speaker) =>
          !query ||
          speaker.character.toLowerCase().includes(query) ||
          speaker.style.toLowerCase().includes(query) ||
          String(speaker.id) === query,
      )
      .slice(0, 25)
      .map((speaker) => ({
        name: `${speaker.character}（${speaker.style}）`,
        value: speaker.id,
      }));
    await interaction.respond(choices);
  } catch {
    await interaction.respond([]);
  }
}

// ------------------------------------------
// 設定コマンド（/config /guild-config）
// ------------------------------------------

function hasManageGuild(command: ChatInputCommandInteraction): boolean {
  return command.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
}

function formatSettings(settings: ReadAloudSettings, speakerLabel: string): string {
  return [
    `自動読み上げ: ${settings.enabled ? "有効" : "無効"}`,
    `話者: ${speakerLabel}`,
    `話速: ${settings.speed}`,
    `音量: ${settings.volume}`,
  ].join("\n");
}

async function handleSettingsCommand(
  deps: ReadAloudDeps,
  command: ChatInputCommandInteraction,
  scope: "guild" | "user",
): Promise<void> {
  const { service } = deps;
  const name = command.commandName;
  const guildId = command.guildId ?? "";
  const userId = command.user.id;
  const sub = command.options.getSubcommand();
  const scopeLabel = scope === "guild" ? "サーバー" : "あなた";

  if (scope === "guild" && sub !== "show" && !hasManageGuild(command)) {
    await command.reply({
      content: "サーバー設定の変更にはサーバー管理権限が必要です。",
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  if (sub === "show") {
    const settings = service.resolvedSettings(guildId, scope === "user" ? userId : undefined);
    const label = await service.speakerLabel(settings.speaker_id);
    await command.reply({
      content: `${scopeLabel}の現在の読み上げ設定\n${formatSettings(settings, label)}`,
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  if (sub === "reset") {
    const deleted = service.resetSettings({ scope, guildId, userId, actor: userId });
    await command.reply({
      content: deleted
        ? `${scopeLabel}の読み上げ設定を削除し、既定値に戻しました。`
        : `${scopeLabel}の読み上げ設定は未保存のため、変更ありません。`,
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  // set: 指定された項目だけを patch にする。
  const patch: Partial<ReadAloudSettings> = {};
  const enabled = command.options.getBoolean("enabled");
  if (enabled !== null) patch.enabled = enabled;
  const speaker = command.options.getInteger("speaker");
  if (speaker !== null) patch.speaker_id = speaker;
  const speed = command.options.getNumber("speed");
  if (speed !== null) patch.speed = speed;
  const volume = command.options.getNumber("volume");
  if (volume !== null) patch.volume = volume;
  if (Object.keys(patch).length === 0) {
    await command.reply({
      content: "変更する項目を1つ以上指定してください。",
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }
  try {
    const next = service.updateSettings({ scope, guildId, userId, actor: userId, patch });
    const label = await service.speakerLabel(next.speaker_id);
    await command.reply({
      content: `${scopeLabel}の読み上げ設定を更新しました。\n${formatSettings(next, label)}`,
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
  } catch (error) {
    await command.reply({
      content: `設定の更新に失敗しました: ${errorMessage(error)}`,
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId, error);
  }
}

// ------------------------------------------
// 辞書コマンド（/dictionary）
// ------------------------------------------

async function handleDictionaryCommand(
  deps: ReadAloudDeps,
  command: ChatInputCommandInteraction,
): Promise<void> {
  const { service } = deps;
  const name = command.commandName;
  const guildId = command.guildId ?? "";
  const userId = command.user.id;
  const sub = command.options.getSubcommand();
  const target = command.options.getString("target") ?? "user";
  const scope: "guild" | "user" = target === "guild" ? "guild" : "user";
  const scopeLabel = scope === "guild" ? "サーバー用" : "自分用";

  if (scope === "guild" && sub !== "list" && !hasManageGuild(command)) {
    await command.reply({
      content: "サーバー用辞書の変更にはサーバー管理権限が必要です。",
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  if (sub === "list") {
    const entries = service.listDictionaryEntries({ scope, guildId, userId });
    if (entries.length === 0) {
      await command.reply({
        content: `${scopeLabel}辞書に登録はありません。`,
        flags: MessageFlags.Ephemeral,
      });
    } else {
      const lines = entries.slice(0, 50).map((entry) => `${entry.word} → ${entry.reading}`);
      const suffix = entries.length > 50 ? `\n…ほか ${entries.length - 50} 件` : "";
      await command.reply({
        content: `${scopeLabel}辞書（${entries.length}件）\n${lines.join("\n")}${suffix}`,
        flags: MessageFlags.Ephemeral,
      });
    }
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  const word = command.options.getString("word") ?? "";
  if (sub === "add") {
    const reading = command.options.getString("reading") ?? "";
    try {
      service.addDictionaryEntry({ scope, guildId, userId, word, reading, actor: userId });
      await command.reply({
        content: `${scopeLabel}辞書に登録しました: ${word} → ${reading}`,
        flags: MessageFlags.Ephemeral,
      });
      execLog(name, guildId || undefined, command.channelId, userId);
    } catch (error) {
      await command.reply({
        content: `辞書の登録に失敗しました: ${errorMessage(error)}`,
        flags: MessageFlags.Ephemeral,
      });
      execLog(name, guildId || undefined, command.channelId, userId, error);
    }
    return;
  }

  // remove
  const removed = service.removeDictionaryEntry({ scope, guildId, userId, word });
  await command.reply({
    content: removed
      ? `${scopeLabel}辞書から削除しました: ${word}`
      : `${scopeLabel}辞書に「${word}」の登録はありません。`,
    flags: MessageFlags.Ephemeral,
  });
  execLog(name, guildId || undefined, command.channelId, userId);
}

// ------------------------------------------
// 文字起こしコマンド（/transcribe）
// ------------------------------------------

async function handleTranscribeCommand(
  deps: ReadAloudDeps,
  command: ChatInputCommandInteraction,
): Promise<void> {
  const { service } = deps;
  const name = command.commandName;
  const guildId = command.guildId ?? "";
  const userId = command.user.id;
  const sub = command.options.getSubcommand();

  if (sub === "status") {
    const config = service.transcriptionConfig(guildId);
    const active = service.transcriptionActive(guildId);
    await command.reply({
      content: [
        `文字起こし設定: ${config.enabled ? "有効" : "無効"}`,
        `投稿先: ${config.channelId ? `<#${config.channelId}>` : "未設定"}`,
        `受信状態: ${active ? "発言を受信中" : "停止中（VC未接続または未開始）"}`,
      ].join("\n"),
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  // start / stop は声を記録する操作のためサーバー管理権限を必須とする。
  if (!hasManageGuild(command)) {
    await command.reply({
      content: "文字起こしの開始・停止にはサーバー管理権限が必要です。",
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  if (sub === "stop") {
    service.stopTranscription(guildId, userId);
    await command.reply({
      content: "文字起こしを停止しました。",
      flags: MessageFlags.Ephemeral,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
    return;
  }

  // start
  const channel = command.options.getChannel("channel");
  const textChannelId = channel?.id ?? command.channelId;
  await command.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const guild = command.guild;
    if (!guild) throw new Error("guild_id and channel_id are required");
    await service.startTranscription({
      guildId,
      textChannelId,
      actor: userId,
      adapterCreator: guild.voiceAdapterCreator,
    });
    await command.editReply({
      content: `文字起こしを開始しました。発言は <#${textChannelId}> に投稿されます。`,
    });
    execLog(name, guildId || undefined, command.channelId, userId);
  } catch (error) {
    await command.editReply({
      content: `文字起こしを開始できませんでした: ${errorMessage(error)}`,
    });
    execLog(name, guildId || undefined, command.channelId, userId, error);
  }
}
