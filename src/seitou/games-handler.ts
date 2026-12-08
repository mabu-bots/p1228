// ==========================================
// ミニゲームのコマンドとボタン処理（suzushiro 移植）
// ==========================================
// /game のメニューとボタン操作、/today /random /profile /ranking
// を担う。ゲームの純粋ロジックは games.ts、ポイント決済は DB 層
// の settleGame（台帳 reason `game:<ゲーム>:<結果>`）に寄せる。
// 進行中セッション（ブラックジャック等）はメッセージIDをキーに
// インメモリで持ち、120秒で失効する（suzushiro の現行仕様）。
// 操作は開始した本人だけが行える。

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from "discord.js";
import { logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import {
  GAME_DISPLAY_NAMES,
  RPS_NAMES,
  blackjackResult,
  blackjackTotal,
  formatGamePoints,
  gamePoints,
  hitBlackjack,
  numberGuessAnswer,
  pickQuizQuestion,
  pickRandomMessage,
  pickToday,
  playCoin,
  playDice,
  playHighLow,
  playRps,
  playSlots,
  spinRoulette,
  startBlackjack,
  type BlackjackState,
  type GameName,
  type GameOutcomeName,
  type QuizQuestion,
  type RpsChoice,
} from "./games.js";
import { errorMessage, expectedGameErrorMessage } from "./shared.js";
import { replyEphemeral } from "./reply.js";

// ------------------------------------------
// セッション管理
// ------------------------------------------

const SESSION_TTL_MS = 120_000;

type GameSession =
  | { kind: "menu"; userId: string; guildId: string; expiresAt: number }
  | {
      kind: "blackjack";
      userId: string;
      guildId: string;
      expiresAt: number;
      state: BlackjackState;
    }
  | { kind: "roulette"; userId: string; guildId: string; expiresAt: number }
  | {
      kind: "quiz";
      userId: string;
      guildId: string;
      expiresAt: number;
      question: QuizQuestion;
    }
  | {
      kind: "numberguess";
      userId: string;
      guildId: string;
      expiresAt: number;
      answer: number;
      tries: number;
    };

const sessions = new Map<string, GameSession>();

function putSession(messageId: string, session: GameSession): void {
  sessions.set(messageId, session);
  const timer = setTimeout(() => {
    if (sessions.get(messageId) === session) sessions.delete(messageId);
  }, SESSION_TTL_MS);
  timer.unref?.();
}

function getSession(messageId: string): GameSession | null {
  const session = sessions.get(messageId);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessions.delete(messageId);
    return null;
  }
  return session;
}

function newSessionBase(
  userId: string,
  guildId: string,
): { userId: string; guildId: string; expiresAt: number } {
  return { userId, guildId, expiresAt: Date.now() + SESSION_TTL_MS };
}

// ------------------------------------------
// 決済
// ------------------------------------------

// ゲーム結果を台帳へ記録する。残高不足なら null を返し、呼び出し側で
// 案内する（suzushiro と同じく、結果そのものは記録されない）。
function settle(
  deps: SeitouDeps,
  interaction: ButtonInteraction | ChatInputCommandInteraction,
  game: GameName,
  outcome: GameOutcomeName,
): { delta: number; balance: number } | null {
  const delta = gamePoints(game, outcome);
  try {
    const result = deps.store.settleGame({
      guildId: interaction.guildId!,
      userId: interaction.user.id,
      eventId: interaction.id,
      game,
      outcome,
      delta,
    });
    return { delta, balance: result.balance };
  } catch (error) {
    if (expectedGameErrorMessage(error) !== undefined) return null;
    throw error;
  }
}

async function replyInsufficient(interaction: ButtonInteraction): Promise<void> {
  await interaction.reply({ content: "ポイントが足りません。", flags: MessageFlags.Ephemeral });
}

// ------------------------------------------
// 表示部品
// ------------------------------------------

function menuEmbed(balance: number): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("🎮 ミニゲーム")
    .setDescription(`遊びたいゲームを選択してください！\n\n💰 所持ポイント: **${balance}pt**`)
    .addFields({
      name: "🎲 ゲーム一覧",
      value:
        "🎲 サイコロ　+10 / -5\n" +
        "🪙 コイントス　0pt\n" +
        "✊ じゃんけん　+15 / -5\n" +
        "🎯 HIGH & LOW　+20 / -5\n" +
        "🎰 スロット　+15 / -5\n" +
        "🎰 JACKPOT　+50\n\n" +
        "✨ 拡張ゲーム: Blackjack / Roulette / Quiz / 数字当て",
    })
    .setColor(0x5865f2);
}

function menuRows(): ActionRowBuilder<ButtonBuilder>[] {
  const button = (customId: string, label: string, emoji: string, style: ButtonStyle) =>
    new ButtonBuilder().setCustomId(customId).setLabel(label).setEmoji(emoji).setStyle(style);
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("game_dice", "サイコロ", "🎲", ButtonStyle.Primary),
      button("game_coin", "コイン", "🪙", ButtonStyle.Primary),
      button("game_rps", "じゃんけん", "✊", ButtonStyle.Success),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("game_high", "HIGH", "⬆️", ButtonStyle.Secondary),
      button("game_low", "LOW", "⬇️", ButtonStyle.Secondary),
      button("game_slots", "スロット", "🎰", ButtonStyle.Danger),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("game_extended_blackjack", "Blackjack", "🃏", ButtonStyle.Primary),
      button("game_extended_roulette", "Roulette", "🎯", ButtonStyle.Danger),
      button("game_extended_quiz", "Quiz", "❓", ButtonStyle.Success),
      button("game_extended_numberguess", "数字当て", "🔢", ButtonStyle.Secondary),
    ),
  ];
}

function backRow(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("game_back")
      .setLabel("ゲーム選択に戻る")
      .setEmoji("🎮")
      .setStyle(ButtonStyle.Secondary),
  );
}

function resultEmbed(args: {
  title: string;
  description: string;
  outcome: GameOutcomeName;
  delta: number;
  balance: number;
  fields?: { name: string; value: string; inline?: boolean }[];
}): EmbedBuilder {
  const color =
    args.outcome === "win" || args.outcome === "jackpot"
      ? 0x00ff00
      : args.outcome === "lose"
        ? 0xff0000
        : 0xffff00;
  const embed = new EmbedBuilder()
    .setTitle(args.title)
    .setDescription(args.description)
    .setColor(args.outcome === "jackpot" ? 0xffd700 : color);
  if (args.fields) embed.addFields(args.fields);
  embed.addFields(
    { name: "ポイント変動", value: formatGamePoints(args.delta), inline: true },
    { name: "所持ポイント", value: `${args.balance}pt`, inline: true },
  );
  return embed;
}

function outcomeText(outcome: GameOutcomeName): string {
  return outcome === "win"
    ? "🎉 あなたの勝ち！"
    : outcome === "jackpot"
      ? "🎉🎉 JACKPOT!! 🎉🎉"
      : outcome === "lose"
        ? "😢 あなたの負け…"
        : "🤝 引き分け！";
}

// ------------------------------------------
// コマンド（星燈）
// ------------------------------------------

export const GAME_COMMAND_NAMES: readonly string[] = [
  "game",
  "today",
  "random",
  "profile",
  "ranking",
];

export async function handleGameCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  const name = interaction.commandName;
  if (!GAME_COMMAND_NAMES.includes(name)) return false;
  const guildId = interaction.guildId!;

  if (name === "game") {
    const balance = deps.store.getPointBalance(guildId, interaction.user.id);
    await interaction.reply({ embeds: [menuEmbed(balance)], components: menuRows() });
    const message = await interaction.fetchReply();
    putSession(message.id, { kind: "menu", ...newSessionBase(interaction.user.id, guildId) });
    return true;
  }

  if (name === "today") {
    const content = pickToday();
    await interaction.reply({
      embeds: [
        new EmbedBuilder().setTitle(content.type).setDescription(content.text).setColor(0x5865f2),
      ],
    });
    return true;
  }

  if (name === "random") {
    const content = pickRandomMessage();
    await interaction.reply({
      embeds: [
        new EmbedBuilder().setTitle(content.type).setDescription(content.text).setColor(0x5865f2),
      ],
    });
    return true;
  }

  if (name === "profile") {
    const target = interaction.options.getUser("user") ?? interaction.user;
    const profile = deps.store.getGameProfile(guildId, target.id);
    const winRate = profile.games > 0 ? ((profile.wins / profile.games) * 100).toFixed(1) : "0.0";
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`👤 ${target.username} のゲームプロフィール`)
          .addFields(
            { name: "💰 ポイント", value: `${profile.balance}pt`, inline: true },
            { name: "🎮 プレイ回数", value: `${profile.games}回`, inline: true },
            { name: "🏆 勝利", value: `${profile.wins}回`, inline: true },
            { name: "💀 敗北", value: `${profile.losses}回`, inline: true },
            { name: "📈 勝率", value: `${winRate}%`, inline: true },
          )
          .setColor(0x5865f2),
      ],
    });
    return true;
  }

  // ranking
  const ranking = deps.store.getGameRanking(guildId, 10);
  if (ranking.length === 0) {
    await replyEphemeral(interaction, "📊 まだランキングデータがありません。", {
      fingerprint: true,
      untrusted: !deps.store.isTrustedGuild(guildId),
    });
    return true;
  }
  const medals = ["🥇", "🥈", "🥉"];
  const lines = ranking.map((row, index) => {
    const medal = medals[index] ?? `${index + 1}.`;
    return `${medal} <@${row.userId}> — ${row.balance}pt`;
  });
  await interaction.reply({
    embeds: [
      new EmbedBuilder()
        .setTitle("🏆 ゲームランキング")
        .setDescription(lines.join("\n"))
        .setColor(0xffd700),
    ],
  });
  return true;
}

// ------------------------------------------
// ボタン（星燈の Interaction ハンドラから呼ばれる）
// ------------------------------------------

const GAME_BUTTON_PREFIXES = ["game_", "gameplus:", "rps_"] as const;

export function isGameButton(customId: string): boolean {
  return GAME_BUTTON_PREFIXES.some((prefix) => customId.startsWith(prefix));
}

export async function handleGameButton(
  deps: SeitouDeps,
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (!isGameButton(interaction.customId)) return false;
  const session = getSession(interaction.message.id);
  if (!session) {
    await interaction.reply({
      content: "このゲームは終了しています。`/game` からやり直してください。",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  if (interaction.user.id !== session.userId) {
    await interaction.reply({
      content: "❌ このゲームを開始したユーザー以外は操作できません。",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  try {
    if (session.kind === "menu") return await handleMenuButton(deps, interaction);
    return await handleExtendedButton(deps, interaction, session);
  } catch (error) {
    logger.error("game_button_failed", { error: errorMessage(error) });
    if (!interaction.replied && !interaction.deferred) {
      await interaction
        .reply({ content: "ゲーム処理中にエラーが発生しました。", flags: MessageFlags.Ephemeral })
        .catch(() => undefined);
    }
    return true;
  }
}

// メニュー側のボタン（通常ゲーム）。
async function handleMenuButton(
  deps: SeitouDeps,
  interaction: ButtonInteraction,
): Promise<boolean> {
  const customId = interaction.customId;
  const guildId = interaction.guildId!;

  if (customId === "game_back") {
    const balance = deps.store.getPointBalance(guildId, interaction.user.id);
    await interaction.update({ embeds: [menuEmbed(balance)], components: menuRows() });
    return true;
  }

  if (customId.startsWith("game_extended_")) {
    const game = customId.replace("game_extended_", "") as GameName;
    return startExtended(deps, interaction, game);
  }

  if (customId === "game_dice") {
    const played = playDice();
    const settled = settle(deps, interaction, "dice", played.result);
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "🎲 サイコロ",
          description: outcomeText(played.result),
          outcome: played.result,
          ...settled,
          fields: [
            { name: "あなた", value: `🎲 ${played.player}`, inline: true },
            { name: "Bot", value: `🎲 ${played.bot}`, inline: true },
          ],
        }),
      ],
      components: [backRow()],
    });
    return true;
  }

  if (customId === "game_coin") {
    // コイントスは勝敗なし（常時 draw・0pt）で記録する。
    const flipped = playCoin();
    const settled = settle(deps, interaction, "coin", "draw");
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "🪙 コイントス",
          description: `コインの結果は……\n\n# ${flipped}！`,
          outcome: "draw",
          ...settled,
        }),
      ],
      components: [backRow()],
    });
    return true;
  }

  if (customId === "game_rps") {
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      (["rock", "paper", "scissors"] as RpsChoice[]).map((choice) =>
        new ButtonBuilder()
          .setCustomId(`rps_${choice}`)
          .setLabel(RPS_NAMES[choice].replace(/^\S+ /, ""))
          .setEmoji(RPS_NAMES[choice].split(" ")[0]!)
          .setStyle(ButtonStyle.Primary),
      ),
    );
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setTitle("✊ じゃんけん")
          .setDescription("手を選んでください！")
          .setColor(0x5865f2),
      ],
      components: [row],
    });
    return true;
  }

  if (customId.startsWith("rps_")) {
    const choice = customId.replace("rps_", "") as RpsChoice;
    const played = playRps(choice);
    const settled = settle(deps, interaction, "rps", played.result);
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "✊ じゃんけん結果",
          description: outcomeText(played.result),
          outcome: played.result,
          ...settled,
          fields: [
            { name: "あなた", value: RPS_NAMES[played.player], inline: true },
            { name: "Bot", value: RPS_NAMES[played.bot], inline: true },
          ],
        }),
      ],
      components: [backRow()],
    });
    return true;
  }

  if (customId === "game_high" || customId === "game_low") {
    const choice = customId === "game_high" ? "high" : "low";
    const played = playHighLow(choice);
    const settled = settle(deps, interaction, "highlow", played.result);
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "🎯 HIGH & LOW",
          description:
            played.result === "win"
              ? "🎉 予想的中！"
              : played.result === "lose"
                ? "😢 予想失敗…"
                : "🤝 同じ数字でした！",
          outcome: played.result,
          ...settled,
          fields: [
            { name: "最初のカード", value: `🃏 ${played.first}`, inline: true },
            { name: "あなたの予想", value: choice === "high" ? "⬆️ HIGH" : "⬇️ LOW", inline: true },
            { name: "次のカード", value: `🃏 ${played.second}`, inline: true },
          ],
        }),
      ],
      components: [backRow()],
    });
    return true;
  }

  if (customId === "game_slots") {
    const played = playSlots();
    const settled = settle(deps, interaction, "slots", played.outcome);
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "🎰 スロット",
          description: `# ${played.reels.join(" | ")}\n\n${played.outcome === "lose" ? "😢 ハズレ…" : outcomeText(played.outcome)}`,
          outcome: played.outcome,
          ...settled,
        }),
      ],
      components: [backRow()],
    });
    return true;
  }

  return true;
}

// 拡張ゲームを開始し、セッションを差し替える。
async function startExtended(
  deps: SeitouDeps,
  interaction: ButtonInteraction,
  game: GameName,
): Promise<boolean> {
  const base = newSessionBase(interaction.user.id, interaction.guildId!);
  const messageId = interaction.message.id;
  if (game === "blackjack") {
    const session: GameSession = { kind: "blackjack", ...base, state: startBlackjack() };
    putSession(messageId, session);
    await interaction.update(blackjackPayload(session.state));
    return true;
  }
  if (game === "roulette") {
    putSession(messageId, { kind: "roulette", ...base });
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setTitle("🎮 ルーレット")
          .setDescription("色を選んでルーレットを回します。")
          .setColor(0x5865f2),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId("gameplus:red")
            .setLabel("赤")
            .setEmoji("🔴")
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId("gameplus:black")
            .setLabel("黒")
            .setEmoji("⚫")
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId("gameplus:green")
            .setLabel("緑")
            .setEmoji("🟢")
            .setStyle(ButtonStyle.Success),
        ),
      ],
    });
    return true;
  }
  if (game === "quiz") {
    const question = pickQuizQuestion();
    putSession(messageId, { kind: "quiz", ...base, question });
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setTitle("🎮 クイズ")
          .setDescription(`❓ ${question.q}`)
          .setColor(0x5865f2),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          question.a.map((answer, index) =>
            new ButtonBuilder()
              .setCustomId(`gameplus:${index}`)
              .setLabel(answer.slice(0, 80))
              .setStyle(ButtonStyle.Primary),
          ),
        ),
      ],
    });
    return true;
  }
  if (game === "numberguess") {
    putSession(messageId, { kind: "numberguess", ...base, answer: numberGuessAnswer(), tries: 0 });
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setTitle("🎮 数字当て")
          .setDescription("1〜6から数字を選んでください。残り3回。")
          .setColor(0x5865f2),
      ],
      components: [numberGuessRow()],
    });
    return true;
  }
  return true;
}

function blackjackPayload(state: BlackjackState): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  return {
    embeds: [
      new EmbedBuilder()
        .setTitle("🎮 ブラックジャック")
        .setDescription(
          `あなた：**${state.player.join(" / ")}** = **${blackjackTotal(state.player)}**\n` +
            `Dealer：**${state.dealer[0]} / ?**\n\nヒットするかスタンドしてください。`,
        )
        .setColor(0x5865f2),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("gameplus:hit")
          .setLabel("Hit")
          .setEmoji("🃏")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId("gameplus:stand")
          .setLabel("Stand")
          .setEmoji("✋")
          .setStyle(ButtonStyle.Success),
      ),
    ],
  };
}

function numberGuessRow(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    [1, 2, 3, 4, 5, 6].map((n) =>
      new ButtonBuilder()
        .setCustomId(`gameplus:${n}`)
        .setLabel(String(n))
        .setStyle(ButtonStyle.Secondary),
    ),
  );
}

// 拡張ゲームのボタン処理。customId の数字は quiz と数字当てで
// 重なるため、セッションの種別で先に分岐する（suzushiro と同じ）。
async function handleExtendedButton(
  deps: SeitouDeps,
  interaction: ButtonInteraction,
  session: GameSession,
): Promise<boolean> {
  const action = interaction.customId.replace(/^gameplus:/, "");
  const messageId = interaction.message.id;

  if (session.kind === "blackjack") {
    if (action === "hit") {
      hitBlackjack(session.state);
      if (blackjackTotal(session.state.player) > 21) {
        const settled = settle(deps, interaction, "blackjack", "lose");
        sessions.delete(messageId);
        if (!settled) {
          await replyInsufficient(interaction);
          return true;
        }
        await interaction.update({
          embeds: [
            resultEmbed({
              title: "🎮 ブラックジャック",
              description: `💥 バースト！合計 **${blackjackTotal(session.state.player)}**`,
              outcome: "lose",
              ...settled,
            }),
          ],
          components: [],
        });
        return true;
      }
      await interaction.update(blackjackPayload(session.state));
      return true;
    }
    if (action === "stand") {
      const outcome = blackjackResult(session.state);
      const settled = settle(deps, interaction, "blackjack", outcome);
      sessions.delete(messageId);
      if (!settled) {
        await replyInsufficient(interaction);
        return true;
      }
      await interaction.update({
        embeds: [
          resultEmbed({
            title: "🎮 ブラックジャック",
            description:
              `結果：あなた **${blackjackTotal(session.state.player)}** / ` +
              `Dealer **${blackjackTotal(session.state.dealer)}**`,
            outcome,
            ...settled,
          }),
        ],
        components: [],
      });
      return true;
    }
    return true;
  }

  if (session.kind === "roulette") {
    if (!["red", "black", "green"].includes(action)) return true;
    const spin = spinRoulette();
    const outcome: GameOutcomeName = spin.color === action ? "win" : "lose";
    const settled = settle(deps, interaction, "roulette", outcome);
    sessions.delete(messageId);
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "🎮 ルーレット",
          description: `出目：**${spin.number} ${spin.color}**\nあなたの選択：**${action}**`,
          outcome,
          ...settled,
        }),
      ],
      components: [],
    });
    return true;
  }

  if (session.kind === "quiz") {
    const index = Number(action);
    const correct = index === session.question.correct;
    const outcome: GameOutcomeName = correct ? "win" : "lose";
    const settled = settle(deps, interaction, "quiz", outcome);
    sessions.delete(messageId);
    if (!settled) {
      await replyInsufficient(interaction);
      return true;
    }
    await interaction.update({
      embeds: [
        resultEmbed({
          title: "🎮 クイズ",
          description: `${correct ? "🎉 正解！" : "❌ 不正解…"}\n正解：**${session.question.a[session.question.correct]}**`,
          outcome,
          ...settled,
        }),
      ],
      components: [],
    });
    return true;
  }

  if (session.kind === "numberguess") {
    const number = Number(action);
    if (![1, 2, 3, 4, 5, 6].includes(number)) return true;
    session.tries++;
    if (number === session.answer) {
      const settled = settle(deps, interaction, "numberguess", "win");
      sessions.delete(messageId);
      if (!settled) {
        await replyInsufficient(interaction);
        return true;
      }
      await interaction.update({
        embeds: [
          resultEmbed({
            title: "🎮 数字当て",
            description: `🎯 正解！答えは **${session.answer}** でした。`,
            outcome: "win",
            ...settled,
          }),
        ],
        components: [],
      });
      return true;
    }
    if (session.tries >= 3) {
      const settled = settle(deps, interaction, "numberguess", "lose");
      sessions.delete(messageId);
      if (!settled) {
        await replyInsufficient(interaction);
        return true;
      }
      await interaction.update({
        embeds: [
          resultEmbed({
            title: "🎮 数字当て",
            description: `💥 3回使い切りました。答えは **${session.answer}** でした。`,
            outcome: "lose",
            ...settled,
          }),
        ],
        components: [],
      });
      return true;
    }
    const hint = number < session.answer ? "⬆️ もっと大きい" : "⬇️ もっと小さい";
    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setTitle("🎮 数字当て")
          .setDescription(`${hint}\n残り **${3 - session.tries}回**`)
          .setColor(0x5865f2),
      ],
      components: [numberGuessRow()],
    });
    return true;
  }

  return true;
}
