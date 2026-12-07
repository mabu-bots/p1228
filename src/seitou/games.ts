// ==========================================
// ミニゲームの純粋ロジック（suzushiro からの移植）
// ==========================================
// 水無瀬組 Bot（suzushiro）の src/games・src/utils/gamePoints.js・
// src/today.js・src/random.js を TypeScript へ移したもの。配当表・
// データ配列・抽選仕様は移植元を正とする。乱数は引数で差し替え
// 可能にし、単体テストで境界を固定する。ポイントの決済は DB 層
// （db/points.ts の settleGame）が担い、ここは持たない。

// ------------------------------------------
// 配当表（suzushiro POINT_RULES が正）
// ------------------------------------------

export type GameName =
  "dice" | "coin" | "rps" | "highlow" | "slots" | "blackjack" | "roulette" | "quiz" | "numberguess";

export type GameOutcomeName = "win" | "lose" | "draw" | "jackpot";

export const GAME_POINT_RULES: Record<GameName, Partial<Record<GameOutcomeName, number>>> = {
  blackjack: { win: 25, lose: -10, draw: 5 },
  roulette: { win: 20, lose: -10 },
  quiz: { win: 15, lose: -5 },
  numberguess: { win: 20, lose: -5 },
  dice: { win: 10, lose: -5, draw: 0 },
  coin: { win: 10, lose: -5, draw: 0 },
  rps: { win: 15, lose: -5, draw: 0 },
  highlow: { win: 20, lose: -5, draw: 0 },
  slots: { win: 15, lose: -5, draw: 0, jackpot: 50 },
};

// 結果に対応するポイント変動量を返す。組み合わせが表に無ければ例外。
export function gamePoints(game: GameName, outcome: GameOutcomeName): number {
  const value = GAME_POINT_RULES[game][outcome];
  if (value === undefined) throw new Error(`unknown result "${outcome}" for game "${game}"`);
  return value;
}

// ゲームの表示名（suzushiro の表示名に合わせる）。
export const GAME_DISPLAY_NAMES: Record<GameName, string> = {
  dice: "サイコロ",
  coin: "コイントス",
  rps: "じゃんけん",
  highlow: "HIGH & LOW",
  slots: "スロット",
  blackjack: "ブラックジャック",
  roulette: "ルーレット",
  quiz: "クイズ",
  numberguess: "数字当て",
};

// 0以上1未満の乱数を1つ引く関数（テスト差し替え用）。
export type Rand = () => number;

function int(rand: Rand, maxExclusive: number): number {
  return Math.floor(rand() * maxExclusive);
}

// ------------------------------------------
// サイコロ / コイントス / じゃんけん
// ------------------------------------------

export function playDice(rand: Rand = Math.random): {
  player: number;
  bot: number;
  result: GameOutcomeName;
} {
  const player = int(rand, 6) + 1;
  const bot = int(rand, 6) + 1;
  return { player, bot, result: player > bot ? "win" : player < bot ? "lose" : "draw" };
}

// コイントスは結果を出すだけで勝敗を付けない（suzushiro の現行仕様。
// 記録は常時 draw・0pt）。
export function playCoin(rand: Rand = Math.random): "表" | "裏" {
  return rand() < 0.5 ? "表" : "裏";
}

export type RpsChoice = "rock" | "paper" | "scissors";

export const RPS_NAMES: Record<RpsChoice, string> = {
  rock: "✊ グー",
  paper: "✋ パー",
  scissors: "✌️ チョキ",
};

const RPS_CHOICES: readonly RpsChoice[] = ["rock", "paper", "scissors"];

export function playRps(
  player: RpsChoice,
  rand: Rand = Math.random,
): { player: RpsChoice; bot: RpsChoice; result: GameOutcomeName } {
  const bot = RPS_CHOICES[int(rand, RPS_CHOICES.length)]!;
  const wins =
    (player === "rock" && bot === "scissors") ||
    (player === "paper" && bot === "rock") ||
    (player === "scissors" && bot === "paper");
  return { player, bot, result: player === bot ? "draw" : wins ? "win" : "lose" };
}

// ------------------------------------------
// HIGH & LOW
// ------------------------------------------
// suzushiro の現行仕様では、最初のカードは予想時点では見せず、
// HIGH / LOW のボタンを押した後に2枚とも引く。同じ数字は引き分け。

export function playHighLow(
  choice: "high" | "low",
  rand: Rand = Math.random,
): { first: number; second: number; result: GameOutcomeName } {
  const first = int(rand, 13) + 1;
  const second = int(rand, 13) + 1;
  let result: GameOutcomeName = "lose";
  if (first === second) result = "draw";
  else if (choice === "high" && second > first) result = "win";
  else if (choice === "low" && second < first) result = "win";
  return { first, second, result };
}

// ------------------------------------------
// スロット
// ------------------------------------------

export const SLOT_SYMBOLS: readonly string[] = ["🍒", "🍋", "🍊", "🍇", "🔔", "⭐", "7️⃣"];

export function playSlots(rand: Rand = Math.random): {
  reels: string[];
  outcome: GameOutcomeName;
} {
  const reels = [
    SLOT_SYMBOLS[int(rand, SLOT_SYMBOLS.length)]!,
    SLOT_SYMBOLS[int(rand, SLOT_SYMBOLS.length)]!,
    SLOT_SYMBOLS[int(rand, SLOT_SYMBOLS.length)]!,
  ];
  let outcome: GameOutcomeName = "lose";
  if (reels[0] === reels[1] && reels[1] === reels[2]) outcome = "jackpot";
  else if (reels[0] === reels[1] || reels[1] === reels[2] || reels[0] === reels[2]) outcome = "win";
  return { reels, outcome };
}

// ------------------------------------------
// ルーレット（色当てのみ）
// ------------------------------------------

const ROULETTE_RED: ReadonlySet<number> = new Set([
  1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36,
]);

export type RouletteColor = "red" | "black" | "green";

export function spinRoulette(rand: Rand = Math.random): { number: number; color: RouletteColor } {
  const number = int(rand, 37);
  return { number, color: number === 0 ? "green" : ROULETTE_RED.has(number) ? "red" : "black" };
}

// ------------------------------------------
// ブラックジャック
// ------------------------------------------
// 1〜11の一様乱数による無限デッキ方式（suzushiro の現行仕様）。
// 11 はエース相当で、合計が21を超えたら1として数え直す。
// ディーラーは合計17未満の間引き続ける。ブラックジャックの
// ボーナスはない。

export interface BlackjackState {
  player: number[];
  dealer: number[];
}

function drawCard(rand: Rand): number {
  return int(rand, 11) + 1;
}

export function blackjackTotal(hand: readonly number[]): number {
  let total = hand.reduce((a, b) => a + b, 0);
  let aces = hand.filter((value) => value === 11).length;
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return total;
}

export function startBlackjack(rand: Rand = Math.random): BlackjackState {
  return { player: [drawCard(rand), drawCard(rand)], dealer: [drawCard(rand), drawCard(rand)] };
}

export function hitBlackjack(state: BlackjackState, rand: Rand = Math.random): BlackjackState {
  state.player.push(drawCard(rand));
  return state;
}

// スタンド時の勝敗を判定する（ディーラーの手番まで進める）。
export function blackjackResult(state: BlackjackState, rand: Rand = Math.random): GameOutcomeName {
  const playerTotal = blackjackTotal(state.player);
  if (playerTotal > 21) return "lose";
  while (blackjackTotal(state.dealer) < 17) state.dealer.push(drawCard(rand));
  const dealerTotal = blackjackTotal(state.dealer);
  if (dealerTotal > 21) return "win";
  if (playerTotal > dealerTotal) return "win";
  if (playerTotal < dealerTotal) return "lose";
  return "draw";
}

// ------------------------------------------
// クイズ（問題は suzushiro からそのまま移植）
// ------------------------------------------

export interface QuizQuestion {
  q: string;
  a: string[];
  correct: number;
}

export const QUIZ_QUESTIONS: readonly QuizQuestion[] = [
  {
    q: "JavaScriptで配列の要素数を取得するプロパティは？",
    a: ["size", "length", "count", "items"],
    correct: 1,
  },
  {
    q: "Discord BotのNode.jsでよく使われるライブラリは？",
    a: ["discord.js", "react.js", "express.css", "numpy.js"],
    correct: 0,
  },
  {
    q: "HTTPのステータスコード404の意味は？",
    a: ["成功", "権限なし", "見つからない", "サーバーエラー"],
    correct: 2,
  },
  {
    q: "2進数の「1010」は10進数で？",
    a: ["8", "10", "12", "14"],
    correct: 1,
  },
  {
    q: "SQLiteのデータベースファイル拡張子として一般的なのは？",
    a: [".db", ".exe", ".html", ".css"],
    correct: 0,
  },
];

export function pickQuizQuestion(rand: Rand = Math.random): QuizQuestion {
  return QUIZ_QUESTIONS[int(rand, QUIZ_QUESTIONS.length)]!;
}

// ------------------------------------------
// 数字当て（答えは1〜6、最大3回、大小ヒント付き）
// ------------------------------------------

export function numberGuessAnswer(rand: Rand = Math.random): number {
  return int(rand, 6) + 1;
}

// ------------------------------------------
// 今日の○○（/today）と今日のひとこと（/random）
// ------------------------------------------
// どちらも先に5%のレア抽選を行い、当たればレア配列から一様抽選、
// 外れれば通常配列から一様抽選する（suzushiro の現行仕様）。
// 日付シードはないため「今日」とは名ばかりのランダム抽選である。

export interface TodayContent {
  type: string;
  text: string;
}

export const TODAY_CONTENTS: readonly TodayContent[] = [
  { type: "🎯 今日の目標", text: "後回しにしていたことを1つ片付けよう！" },
  { type: "💡 今日のチャレンジ", text: "普段やらないことを1つやってみよう！" },
  { type: "🍜 今日のおすすめ", text: "今日は好きなものを食べて、自分を甘やかそう。" },
  { type: "🎵 今日の気分", text: "お気に入りの曲を聴いてテンションを上げよう！" },
  { type: "🐱 今日のひとこと", text: "焦らなくて大丈夫。自分のペースでいこう。" },
  { type: "🌱 今日のテーマ", text: "昨日の自分より、ほんの少しだけ前へ。" },
  { type: "🍀 今日のラッキー行動", text: "いつもより少し早く行動してみよう！" },
  { type: "☕ 今日の休憩", text: "頑張りすぎる前に、ちゃんと休もう。" },
  { type: "🤝 今日のミッション", text: "誰かに「ありがとう」と伝えてみよう。" },
  { type: "🎮 今日の遊び", text: "今日は思いっきり好きなことを楽しもう！" },
];

export const TODAY_RARE_CONTENTS: readonly TodayContent[] = [
  { type: "👑 今日の超レア", text: "今日はあなたが主人公。何か面白いことが起こるかも！" },
  { type: "🌈 今日の超レア", text: "最高の一日になる予感。小さな幸せを探してみよう！" },
  { type: "💎 今日の超レア", text: "このメッセージを見たあなたは超ラッキー！" },
];

export const RANDOM_MESSAGES: readonly TodayContent[] = [
  { type: "🍀 ラッキー", text: "今日は小さな挑戦がいい結果につながるかも！" },
  { type: "😂 ネタ", text: "今日は何をしてもだいたいヨシ！" },
  { type: "💪 励まし", text: "無理しなくても大丈夫。ちょっとずつ進もう！" },
  { type: "🤔 謎の一言", text: "冷蔵庫を開けると、何かが起こるかもしれない。" },
  { type: "😴 ひとやすみ", text: "今日は少し休むのも立派な仕事です。" },
  { type: "✨ 名言っぽい", text: "迷ったら、とりあえずやってみよう。" },
  { type: "🐱 にゃんこ", text: "にゃーん。今日はそれでいい。" },
  { type: "🎮 ゲーム", text: "今日はセーブを忘れずに。" },
  { type: "🍜 食欲", text: "何か美味しいものを食べると幸せになれそう。" },
  { type: "🌱 成長", text: "昨日の自分より1ミリだけ前へ進もう。" },
];

export const RANDOM_RARE_MESSAGES: readonly string[] = [
  "今日は何をやってもうまくいく……かもしれない！",
  "すごく良いことが起こる予感！",
  "このメッセージを見たあなたは超ラッキー！",
  "今日は主人公の日です。",
  "何か新しいことを始めるなら今日！",
];

export function pickToday(rand: Rand = Math.random): TodayContent {
  if (rand() < 0.05) return TODAY_RARE_CONTENTS[int(rand, TODAY_RARE_CONTENTS.length)]!;
  return TODAY_CONTENTS[int(rand, TODAY_CONTENTS.length)]!;
}

export function pickRandomMessage(rand: Rand = Math.random): TodayContent {
  if (rand() < 0.05) {
    return {
      type: "👑 激レア",
      text: RANDOM_RARE_MESSAGES[int(rand, RANDOM_RARE_MESSAGES.length)]!,
    };
  }
  return RANDOM_MESSAGES[int(rand, RANDOM_MESSAGES.length)]!;
}

// ポイント変動の表示（suzushiro の formatPoints と同じ）。
export function formatGamePoints(points: number): string {
  if (points > 0) return `📈 +${points}pt`;
  if (points < 0) return `📉 ${points}pt`;
  return "➖ 0pt";
}
