// ==========================================
// 読み上げ Bot のスラッシュコマンド定義
// ==========================================
// 登録用 JSON の正。言ノ葉・紡言で共通の8件。
// /join /leave /say は旧実装（workers/src/sync-commands.ts）の定義と、
// 名前・説明・オプション・チャンネル種別・最大長を一致させてある。
// /config /guild-config /dictionary /speakers は完備化で追加した
// 新規コマンド（設定・辞書の編集手段。DESIGN §6-5 の決定）。
// /transcribe は文字起こし機能（2026-12-05 追加）。

import {
  ChannelType,
  SlashCommandBuilder,
  type RESTPostAPIApplicationCommandsJSONBody,
} from "discord.js";

// ------------------------------------------
// コマンド定義（3件）
// ------------------------------------------

const join = new SlashCommandBuilder()
  .setName("join")
  .setDescription("指定したボイスチャンネルに接続します")
  .addChannelOption((option) =>
    option
      .setName("channel")
      .setDescription("接続先チャンネル")
      .setRequired(true)
      .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice),
  );

const leave = new SlashCommandBuilder()
  .setName("leave")
  .setDescription("ボイスチャンネルから退出します");

const say = new SlashCommandBuilder()
  .setName("say")
  .setDescription("指定した文章を読み上げます")
  .addStringOption((option) =>
    option.setName("text").setDescription("読み上げる文章").setRequired(true).setMaxLength(1000),
  );

// ------------------------------------------
// 設定コマンド（/config = 自分用、/guild-config = サーバー用）
// ------------------------------------------

// set サブコマンドの共通オプション（全て任意。指定分だけ変更する）。
function addSettingsOptions(
  builder: import("discord.js").SlashCommandSubcommandBuilder,
): import("discord.js").SlashCommandSubcommandBuilder {
  return builder
    .addBooleanOption((option) =>
      option.setName("enabled").setDescription("自動読み上げの有効 / 無効"),
    )
    .addIntegerOption((option) =>
      option
        .setName("speaker")
        .setDescription("話者（名前で検索できます）")
        .setAutocomplete(true)
        .setMinValue(0)
        .setMaxValue(100000),
    )
    .addNumberOption((option) =>
      option.setName("speed").setDescription("話速（0.5〜2.0）").setMinValue(0.5).setMaxValue(2.0),
    )
    .addNumberOption((option) =>
      option.setName("volume").setDescription("音量（0.0〜2.0）").setMinValue(0.0).setMaxValue(2.0),
    );
}

function settingsCommand(name: string, description: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .addSubcommand((sub) => sub.setName("show").setDescription("現在の設定を表示します"))
    .addSubcommand((sub) =>
      addSettingsOptions(sub.setName("set").setDescription("設定を変更します（指定した項目だけ）")),
    )
    .addSubcommand((sub) => sub.setName("reset").setDescription("設定を削除し、既定値に戻します"));
}

const config = settingsCommand("config", "自分の読み上げ設定を管理します");
const guildConfig = settingsCommand(
  "guild-config",
  "サーバーの読み上げ設定を管理します（変更はサーバー管理権限が必要）",
);

// ------------------------------------------
// 辞書コマンド
// ------------------------------------------

function addTargetOption(
  builder: import("discord.js").SlashCommandSubcommandBuilder,
): import("discord.js").SlashCommandSubcommandBuilder {
  return builder.addStringOption((option) =>
    option
      .setName("target")
      .setDescription("対象（サーバー用はサーバー管理権限が必要）")
      .addChoices({ name: "自分用", value: "user" }, { name: "サーバー用", value: "guild" }),
  );
}

const dictionary = new SlashCommandBuilder()
  .setName("dictionary")
  .setDescription("読み上げ辞書（単語の読み方）を管理します")
  .addSubcommand((sub) =>
    addTargetOption(
      sub
        .setName("add")
        .setDescription("単語の読みを登録します")
        .addStringOption((option) =>
          option.setName("word").setDescription("単語").setRequired(true).setMaxLength(100),
        )
        .addStringOption((option) =>
          option
            .setName("reading")
            .setDescription("読み（かな）")
            .setRequired(true)
            .setMaxLength(100),
        ),
    ),
  )
  .addSubcommand((sub) =>
    addTargetOption(
      sub
        .setName("remove")
        .setDescription("単語の読みを削除します")
        .addStringOption((option) =>
          option.setName("word").setDescription("単語").setRequired(true).setMaxLength(100),
        ),
    ),
  )
  .addSubcommand((sub) =>
    addTargetOption(sub.setName("list").setDescription("登録済みの読みを一覧表示します")),
  );

// ------------------------------------------
// 話者一覧
// ------------------------------------------

const speakers = new SlashCommandBuilder()
  .setName("speakers")
  .setDescription("使える話者（声）の一覧を表示します");

// ------------------------------------------
// 文字起こしコマンド
// ------------------------------------------

const transcribe = new SlashCommandBuilder()
  .setName("transcribe")
  .setDescription("ボイスチャンネルの発言を文字起こしします")
  .addSubcommand((sub) =>
    sub
      .setName("start")
      .setDescription("文字起こしを開始します（サーバー管理権限が必要）")
      .addChannelOption((option) =>
        option
          .setName("channel")
          .setDescription("投稿先テキストチャンネル（省略時はこのチャンネル）")
          .addChannelTypes(ChannelType.GuildText),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName("stop").setDescription("文字起こしを停止します（サーバー管理権限が必要）"),
  )
  .addSubcommand((sub) => sub.setName("status").setDescription("文字起こしの状態を表示します"));

// 登録用の JSON 配列（Bot 起動時にまとめて登録する）。
export const READ_ALOUD_COMMANDS: RESTPostAPIApplicationCommandsJSONBody[] = [
  join.toJSON(),
  leave.toJSON(),
  say.toJSON(),
  config.toJSON(),
  guildConfig.toJSON(),
  dictionary.toJSON(),
  speakers.toJSON(),
  transcribe.toJSON(),
];
