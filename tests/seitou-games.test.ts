// ==========================================
// ミニゲーム（suzushiro 移植）のテスト
// ==========================================
// 純粋ロジック（配当表・各ゲームの判定・データ配列）と、DB 層の
// 決済・集計（settleGame / adjustGamePoints / プロフィール /
// ランキング / 統計）が suzushiro の仕様どおりであることを検証する。

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db/index.js";
import {
  GAME_POINT_RULES,
  RANDOM_MESSAGES,
  RANDOM_RARE_MESSAGES,
  TODAY_CONTENTS,
  TODAY_RARE_CONTENTS,
  blackjackResult,
  blackjackTotal,
  gamePoints,
  hitBlackjack,
  pickRandomMessage,
  pickToday,
  playCoin,
  playDice,
  playHighLow,
  playRps,
  playSlots,
  spinRoulette,
  startBlackjack,
} from "../src/seitou/games.js";

// 決め打ち乱数: 値を順に返し、尽きたら最後の値を繰り返す。
function seqRand(values: number[]): () => number {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

test("配当表は suzushiro の POINT_RULES と一致する", () => {
  assert.deepEqual(GAME_POINT_RULES, {
    blackjack: { win: 25, lose: -10, draw: 5 },
    roulette: { win: 20, lose: -10 },
    quiz: { win: 15, lose: -5 },
    numberguess: { win: 20, lose: -5 },
    dice: { win: 10, lose: -5, draw: 0 },
    coin: { win: 10, lose: -5, draw: 0 },
    rps: { win: 15, lose: -5, draw: 0 },
    highlow: { win: 20, lose: -5, draw: 0 },
    slots: { win: 15, lose: -5, draw: 0, jackpot: 50 },
  });
  assert.equal(gamePoints("slots", "jackpot"), 50);
  assert.throws(() => gamePoints("roulette", "draw"));
});

test("サイコロ: 大小で勝敗、同目は引き分け", () => {
  assert.equal(playDice(seqRand([0.99, 0.0])).result, "win");
  assert.equal(playDice(seqRand([0.0, 0.99])).result, "lose");
  assert.equal(playDice(seqRand([0.5, 0.5])).result, "draw");
});

test("コイントス: 0.5未満で表、それ以外は裏", () => {
  assert.equal(
    playCoin(() => 0.49),
    "表",
  );
  assert.equal(
    playCoin(() => 0.5),
    "裏",
  );
});

test("じゃんけん: 勝敗表どおり", () => {
  // Bot は choices[0]=rock を出す乱数
  assert.equal(playRps("paper", () => 0).result, "win");
  assert.equal(playRps("scissors", () => 0).result, "lose");
  assert.equal(playRps("rock", () => 0).result, "draw");
});

test("HIGH & LOW: 同じ数字は引き分け、予想一致で勝ち", () => {
  // first=1, second=13
  assert.equal(playHighLow("high", seqRand([0, 0.99])).result, "win");
  assert.equal(playHighLow("low", seqRand([0, 0.99])).result, "lose");
  assert.equal(playHighLow("high", seqRand([0.5, 0.5])).result, "draw");
});

test("スロット: 3揃いはジャックポット、2揃いは勝ち", () => {
  assert.equal(playSlots(seqRand([0, 0, 0])).outcome, "jackpot");
  assert.equal(playSlots(seqRand([0, 0, 0.2])).outcome, "win");
  assert.equal(playSlots(seqRand([0, 0.2, 0.4])).outcome, "lose");
});

test("ルーレット: 0は緑、赤集合と黒の判定", () => {
  assert.deepEqual(
    spinRoulette(() => 0),
    { number: 0, color: "green" },
  );
  assert.equal(spinRoulette(() => 0.03).color, "red"); // 1
  assert.equal(spinRoulette(() => 0.06).color, "black"); // 2
});

test("ブラックジャック: エースの読み替えとディーラー17未満継続", () => {
  assert.equal(blackjackTotal([11, 9, 5]), 15);
  assert.equal(blackjackTotal([11, 10]), 21);
  const state = startBlackjack(seqRand([0.85, 0.85, 0.45, 0.45]));
  assert.deepEqual(state.player, [10, 10]);
  hitBlackjack(state, () => 0);
  assert.equal(blackjackTotal(state.player), 21);
  // ディーラーは 10,10=20 で引かない
  assert.equal(
    blackjackResult(state, () => 0),
    "win",
  );
  // バーストは即負け
  const bust = { player: [10, 10, 5], dealer: [10, 10] };
  assert.equal(
    blackjackResult(bust, () => 0),
    "lose",
  );
  // 同点は引き分け（配当 +5）
  const draw = { player: [10, 10], dealer: [10, 10] };
  assert.equal(
    blackjackResult(draw, () => 0),
    "draw",
  );
});

test("today/random: データ件数とレア抽選（5%）", () => {
  assert.equal(TODAY_CONTENTS.length, 10);
  assert.equal(TODAY_RARE_CONTENTS.length, 3);
  assert.equal(RANDOM_MESSAGES.length, 10);
  assert.equal(RANDOM_RARE_MESSAGES.length, 5);
  // レア抽選に当たる乱数（0.04 < 0.05）→ レア配列の先頭
  assert.equal(pickToday(seqRand([0.04, 0])).type, TODAY_RARE_CONTENTS[0]!.type);
  assert.equal(pickRandomMessage(seqRand([0.04, 0])).type, "👑 激レア");
  // 外れれば通常配列
  assert.equal(pickToday(seqRand([0.5, 0])).type, TODAY_CONTENTS[0]!.type);
});

// ------------------------------------------
// DB 決済・集計
// ------------------------------------------

function openStore() {
  return openDatabase({ path: ":memory:" });
}

test("settleGame: 残高へ反映され、同じ event は冪等", () => {
  const store = openStore();
  const first = store.settleGame({
    guildId: "g",
    userId: "u",
    eventId: "e1",
    game: "dice",
    outcome: "win",
    delta: 10,
  });
  assert.deepEqual(first, { balance: 10, delta: 10 });
  const again = store.settleGame({
    guildId: "g",
    userId: "u",
    eventId: "e1",
    game: "dice",
    outcome: "win",
    delta: 10,
  });
  assert.deepEqual(again, first);
  assert.equal(store.getPointBalance("g", "u"), 10);
  store.close();
});

test("settleGame: 残高が負数になる結果は記録ごと拒否する", () => {
  const store = openStore();
  store.settleGame({
    guildId: "g",
    userId: "u",
    eventId: "e1",
    game: "dice",
    outcome: "win",
    delta: 5,
  });
  assert.throws(
    () =>
      store.settleGame({
        guildId: "g",
        userId: "u",
        eventId: "e2",
        game: "blackjack",
        outcome: "lose",
        delta: -10,
      }),
    /insufficient points/,
  );
  assert.equal(store.getPointBalance("g", "u"), 5);
  assert.equal(store.getGameProfile("g", "u").games, 1);
  store.close();
});

test("プロフィール集計: 勝敗・引き分けを台帳から数える", () => {
  const store = openStore();
  const play = (
    eventId: string,
    game: string,
    outcome: "win" | "lose" | "draw" | "jackpot",
    delta: number,
  ) => store.settleGame({ guildId: "g", userId: "u", eventId, game, outcome, delta });
  play("e1", "dice", "win", 10);
  play("e2", "slots", "jackpot", 50);
  play("e3", "rps", "lose", -5);
  play("e4", "dice", "draw", 0);
  const profile = store.getGameProfile("g", "u");
  assert.deepEqual(profile, { balance: 55, games: 4, wins: 2, losses: 1, draws: 1 });
  store.close();
});

test("adjustGamePoints と game-logs / game-stats の集計", () => {
  const store = openStore();
  store.settleGame({
    guildId: "g",
    userId: "u1",
    eventId: "e1",
    game: "dice",
    outcome: "win",
    delta: 10,
  });
  const adjusted = store.adjustGamePoints({
    guildId: "g",
    userId: "u2",
    eventId: "a1",
    amount: 100,
    reason: "補填",
  });
  assert.deepEqual(adjusted, { balance: 100, delta: 100, before: 0 });
  // 残高が負数になる調整は拒否
  assert.throws(
    () =>
      store.adjustGamePoints({
        guildId: "g",
        userId: "u2",
        eventId: "a2",
        amount: -101,
        reason: "過剰",
      }),
    /insufficient points/,
  );

  const all = store.listGameLedger("g", {});
  assert.equal(all.length, 2);
  const systemOnly = store.listGameLedger("g", { game: "system" });
  assert.equal(systemOnly.length, 1);
  assert.equal(systemOnly[0]!.adminReason, "補填");
  const diceOnly = store.listGameLedger("g", { game: "dice" });
  assert.equal(diceOnly.length, 1);

  const stats = store.getGameStats("g");
  assert.equal(stats.total.games, 1);
  assert.equal(stats.total.users, 1);
  assert.equal(stats.byGame[0]!.game, "dice");

  const ranking = store.getGameRanking("g", 10);
  assert.deepEqual(
    ranking.map((row) => row.userId),
    ["u2", "u1"],
  );
  store.close();
});
