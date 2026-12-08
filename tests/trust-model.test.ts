// ==========================================
// 信頼モデルのテスト
// ==========================================
// 信頼リスト・ブラックリストの DB 管理、未信頼ギルドでの
// 機能ゲート・濫用スコア/タールピット・高コスト機能の隔離・
// カナリア・指紋、信頼判断レポート、オーナー用コマンドと、
// dispatcher の信頼モデルパイプラインを検証する。
// 信頼済みギルド（夜凪）では従来挙動が変わらないことも担保する。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatInputCommandInteraction, Client } from "discord.js";
import {
  DEFAULT_TRUSTED_GUILD_ID,
  opsWebhookUrlFromEnv,
  ownerUserIdFromEnv,
  premiumGuildIdsFromEnv,
} from "../src/trust.js";
import { openDatabase, type Store } from "../src/db/index.js";
import { StarSettings } from "../src/seitou/settings.js";
import { SeitouState } from "../src/seitou/state.js";
import type { SeitouDeps } from "../src/seitou/deps.js";
import { guildFingerprint, withFingerprint } from "../src/seitou/fingerprint.js";
import {
  FEATURES_ENABLED_KEY,
  enabledFeatureNames,
  isFeatureEnabled,
} from "../src/seitou/feature-gate.js";
import {
  ABUSE_POINTS,
  RateTracker,
  isRateExceeded,
  pickFakeErrorMessage,
  shouldReturnFakeError,
  stageForScore,
  stageLabel,
  tarpitRoll,
} from "../src/seitou/abuse.js";
import { recordAbuse } from "../src/seitou/abuse-service.js";
import { buildOpsMessage, notifyOps } from "../src/seitou/ops-notify.js";
import { PREMIUM_QUOTA, decidePremium, premiumDayKey } from "../src/seitou/premium.js";
import {
  SEITOU_COMMANDS,
  buildSeitouCommands,
  buildUntrustedGuildCommands,
} from "../src/seitou/commands.js";
import { dispatchCommand } from "../src/seitou/dispatcher.js";
import { handleFeaturesCommand } from "../src/seitou/features.js";

const OWNER_ID = "owner-1";
const TRUSTED = DEFAULT_TRUSTED_GUILD_ID;

// ------------------------------------------
// フィクスチャ
// ------------------------------------------

interface FakeReply {
  content: string;
}

function fakeInteraction(args: {
  commandName: string;
  guildId?: string;
  userId?: string;
  subcommand?: string;
  strings?: Record<string, string | null>;
  permissions?: bigint;
  onGuildLeave?: () => void;
}): { interaction: ChatInputCommandInteraction; replies: FakeReply[] } {
  const replies: FakeReply[] = [];
  const guildId = args.guildId ?? "g1";
  const interaction = {
    commandName: args.commandName,
    guildId,
    guild: {
      id: guildId,
      name: "テストギルド",
      ownerId: "guild-owner-1",
      memberCount: 42,
      leave: async () => {
        args.onGuildLeave?.();
      },
    },
    channelId: "c1",
    id: "ix1",
    user: { id: args.userId ?? "u1" },
    memberPermissions: { bitfield: args.permissions ?? 32n },
    inGuild: () => true,
    options: {
      getSubcommand: () => {
        if (args.subcommand === undefined) throw new Error("no subcommand");
        return args.subcommand;
      },
      getString: (name: string, required?: boolean) => {
        const value = args.strings?.[name] ?? null;
        if (required && value === null) throw new Error("missing option");
        return value;
      },
    },
    reply: async (payload: { content: string }) => {
      replies.push({ content: payload.content });
    },
    deferReply: async () => {},
    editReply: async (payload: { content: string }) => {
      replies.push({ content: payload.content });
    },
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, replies };
}

function makeDeps(args: {
  store: Store;
  ownerUserId?: string | null;
  premiumGuildIds?: readonly string[];
  fetchFn?: typeof fetch;
  now?: () => Date;
  onLeave?: () => void;
}): SeitouDeps {
  const client = {
    application: null,
    rest: { put: async () => [] },
    guilds: {
      fetch: async (id: string) => ({
        id,
        leave: async () => {
          args.onLeave?.();
        },
      }),
    },
  } as unknown as Client;
  return {
    store: args.store,
    settings: new StarSettings(args.store),
    state: new SeitouState(),
    client,
    llamaBaseUrl: "http://127.0.0.1:8080",
    ownerUserId: args.ownerUserId === undefined ? OWNER_ID : args.ownerUserId,
    premiumGuildIds: args.premiumGuildIds ?? [],
    opsWebhookUrl: "https://ops.example.invalid/webhook",
    fetchFn: args.fetchFn ?? (async () => new Response(null, { status: 204 })),
    now: args.now,
  };
}

function memoryStore(): Store {
  return openDatabase({ path: ":memory:" });
}

// ------------------------------------------
// 環境変数
// ------------------------------------------

test("env: オーナー ID・許可ギルド・Webhook URL の読み取り", () => {
  assert.equal(ownerUserIdFromEnv({}), null);
  assert.equal(ownerUserIdFromEnv({ P1228_OWNER_USER_ID: " 123 " }), "123");
  assert.deepEqual(premiumGuildIdsFromEnv({}), []);
  assert.deepEqual(premiumGuildIdsFromEnv({ P1228_PREMIUM_GUILDS: " g1, g2,,g3 " }), [
    "g1",
    "g2",
    "g3",
  ]);
  assert.equal(opsWebhookUrlFromEnv({}), null);
  assert.equal(opsWebhookUrlFromEnv({ P1228_OPS_WEBHOOK_URL: " https://x " }), "https://x");
});

// ------------------------------------------
// 信頼リストとブラックリスト（DB）
// ------------------------------------------

test("trust db: 既定ギルドは常時信頼済みで、外すこともブロックもできない", () => {
  const store = memoryStore();
  try {
    assert.equal(store.isTrustedGuild(TRUSTED), true);
    assert.equal(store.isTrustedGuild("g1"), false);
    assert.equal(store.removeTrustedGuild(TRUSTED), false);
    assert.equal(store.isTrustedGuild(TRUSTED), true);
    assert.equal(store.blockGuild(TRUSTED, "理由", OWNER_ID), false);
    assert.equal(store.isBlockedGuild(TRUSTED), false);
    const list = store.listTrustedGuilds();
    assert.equal(list[0]!.guild_id, TRUSTED);
    assert.equal(list[0]!.is_default, true);
  } finally {
    store.close();
  }
});

test("trust db: 信頼リストの追加・削除とブラックリストの登録・解除", () => {
  const store = memoryStore();
  try {
    assert.equal(store.addTrustedGuild("g1", OWNER_ID), true);
    assert.equal(store.addTrustedGuild("g1", OWNER_ID), false);
    assert.equal(store.isTrustedGuild("g1"), true);
    assert.equal(store.removeTrustedGuild("g1"), true);
    assert.equal(store.removeTrustedGuild("g1"), false);
    assert.equal(store.isTrustedGuild("g1"), false);

    assert.equal(store.blockGuild("g2", "悪質な探索行為", OWNER_ID), true);
    assert.equal(store.isBlockedGuild("g2"), true);
    assert.deepEqual(
      store.listBlockedGuilds().map((entry) => entry.guild_id),
      ["g2"],
    );
    assert.equal(store.unblockGuild("g2"), true);
    assert.equal(store.unblockGuild("g2"), false);
    assert.equal(store.isBlockedGuild("g2"), false);
  } finally {
    store.close();
  }
});

// ------------------------------------------
// 指紋
// ------------------------------------------

test("fingerprint: 決定的な8桁 hex で、本文末尾に識別子行が付く", () => {
  const fp = guildFingerprint("123456789012345678");
  assert.match(fp, /^[0-9a-f]{8}$/);
  assert.equal(fp, guildFingerprint("123456789012345678"));
  assert.notEqual(fp, guildFingerprint("999"));
  assert.equal(withFingerprint("本文", "g1"), `本文\n（識別子: ${guildFingerprint("g1")}）`);
});

// ------------------------------------------
// 機能ゲート
// ------------------------------------------

test("feature-gate: 既定は全て無効、対象外は常に有効、ON で通る", () => {
  const store = memoryStore();
  try {
    const settings = new StarSettings(store);
    const empty = settings.getAll("g1");
    assert.equal(isFeatureEnabled(empty, "points"), false);
    assert.equal(isFeatureEnabled(empty, "ai"), false);
    assert.equal(isFeatureEnabled(empty, "ping"), true);
    assert.equal(isFeatureEnabled(empty, "features"), true);
    assert.equal(isFeatureEnabled(empty, "debug-admin"), true);
    assert.equal(isFeatureEnabled(empty, "owner"), true);

    settings.set("g1", FEATURES_ENABLED_KEY, ["points"]);
    const after = settings.getAll("g1");
    assert.deepEqual(enabledFeatureNames(after), ["points"]);
    assert.equal(isFeatureEnabled(after, "points"), true);
    assert.equal(isFeatureEnabled(after, "lottery"), false);

    // 壊れた値（配列でない）は空として扱う。
    settings.set("g1", FEATURES_ENABLED_KEY, "points");
    assert.equal(isFeatureEnabled(settings.getAll("g1"), "points"), false);
  } finally {
    store.close();
  }
});

// ------------------------------------------
// 濫用スコアと段階
// ------------------------------------------

test("abuse: 加算点の定数が仕様どおり", () => {
  assert.deepEqual(ABUSE_POINTS, {
    rate: 2,
    forbidden: 5,
    disabled_premium: 3,
    honeypot: 20,
    canary: 30,
    quota_spam: 3,
  });
});

test("abuse: stageForScore の境界と表示名（段階4は自動退出ではない）", () => {
  assert.equal(stageForScore(0), 0);
  assert.equal(stageForScore(19), 0);
  assert.equal(stageForScore(20), 1);
  assert.equal(stageForScore(49), 1);
  assert.equal(stageForScore(50), 2);
  assert.equal(stageForScore(99), 2);
  assert.equal(stageForScore(100), 3);
  assert.equal(stageForScore(199), 3);
  assert.equal(stageForScore(200), 4);
  assert.equal(stageForScore(1000), 4);
  assert.equal(stageLabel(2), "タールピット");
  assert.equal(stageLabel(4), "機能全停止（緊急）");
});

test("abuse: レート判定は窓と上限で決まる", () => {
  const now = 100_000;
  assert.equal(isRateExceeded([now, now, now, now, now], now), false);
  assert.equal(isRateExceeded([now, now, now, now, now, now], now), true);
  // 窓の外は数えない。
  assert.equal(isRateExceeded([0, 0, 0, 0, 0, 0, now], now), false);
  const tracker = new RateTracker();
  let exceeded = false;
  for (let i = 0; i < 6; i++) exceeded = tracker.check("g:u", now);
  assert.equal(exceeded, true);
  assert.equal(tracker.check("g:other", now), false);
});

test("abuse: タールピットの疑似乱数は決定的で、フェイク判定と文面が一致する", () => {
  const at = new Date("2026-12-08T12:34:56.000Z");
  const roll = tarpitRoll("g1", "u1", at);
  assert.ok(roll >= 0 && roll < 1);
  assert.equal(roll, tarpitRoll("g1", "u1", at));
  // 同じ分の中では秒が違っても同じ値。
  assert.equal(roll, tarpitRoll("g1", "u1", new Date("2026-12-08T12:34:01.000Z")));
  assert.equal(shouldReturnFakeError("g1", "u1", at), roll < 0.3);
  assert.ok(pickFakeErrorMessage("g1", "u1", at).length > 0);
});

// ------------------------------------------
// 高コスト機能の隔離
// ------------------------------------------

test("premium: クォータ定数と判定", () => {
  assert.equal(PREMIUM_QUOTA.ai.dailyLimit, 20);
  assert.equal(PREMIUM_QUOTA.readaloud.dailyLimit, 5000);
  const base = { guildId: "g1", allowedGuilds: ["g1"], kind: "ai" as const };
  assert.deepEqual(decidePremium({ ...base, usedToday: 0, amount: 1 }), { allowed: true });
  assert.deepEqual(decidePremium({ ...base, usedToday: 19, amount: 1 }), { allowed: true });
  assert.deepEqual(decidePremium({ ...base, usedToday: 20, amount: 1 }), {
    allowed: false,
    reason: "quota_exceeded",
  });
  assert.deepEqual(decidePremium({ ...base, guildId: "gX", usedToday: 0, amount: 1 }), {
    allowed: false,
    reason: "not_allowlisted",
  });
  // 読み上げは文字数で判定する。
  assert.deepEqual(
    decidePremium({
      guildId: "g1",
      allowedGuilds: ["g1"],
      usedToday: 4990,
      amount: 11,
      kind: "readaloud",
    }),
    { allowed: false, reason: "quota_exceeded" },
  );
});

test("premium: premiumDayKey は JST の日付", () => {
  // 2026-12-08 15:30 UTC = 2026-12-09 00:30 JST
  assert.equal(premiumDayKey(new Date("2026-12-08T15:30:00.000Z")), "2026-12-09");
  assert.equal(premiumDayKey(new Date("2026-12-08T14:59:00.000Z")), "2026-12-08");
});

// ------------------------------------------
// DB アクセサ（migration 006）
// ------------------------------------------

test("db: abuse_scores と premium_usage の加算・取得と一覧", () => {
  const store = memoryStore();
  try {
    assert.equal(store.getAbuseScore("g1", "u1"), 0);
    assert.equal(store.addAbuseScore("g1", "u1", 20), 20);
    assert.equal(store.addAbuseScore("g1", "u1", 5), 25);
    assert.equal(store.addAbuseScore("g1", "u2", 30), 30);
    assert.equal(store.getGuildAbuseTotal("g1"), 55);
    assert.equal(store.getGuildAbuseTotal("gX"), 0);
    assert.deepEqual(
      store.listGuildAbuseScores("g1").map((entry) => [entry.user_id, entry.score]),
      [
        ["u2", 30],
        ["u1", 25],
      ],
    );
    assert.deepEqual(
      store.listGuildAbuseTotals().map((entry) => [entry.guild_id, entry.total, entry.user_count]),
      [["g1", 55, 2]],
    );

    assert.equal(store.getPremiumUsage("g1", "2026-12-08", "ai"), 0);
    assert.equal(store.addPremiumUsage("g1", "2026-12-08", "ai", 1), 1);
    assert.equal(store.addPremiumUsage("g1", "2026-12-08", "ai", 2), 3);
    assert.equal(store.addPremiumUsage("g1", "2026-12-08", "readaloud", 120), 120);
    assert.equal(store.getPremiumUsage("g1", "2026-12-09", "ai"), 0);
  } finally {
    store.close();
  }
});

// ------------------------------------------
// 運営通報（信頼判断レポート）
// ------------------------------------------

test("ops: レポートには判断材料が入り、送信失敗でも例外にしない", async () => {
  const message = buildOpsMessage({
    kind: "honeypot",
    guildId: "g1",
    guildName: "テストギルド",
    guildOwnerId: "guild-owner-1",
    memberCount: 42,
    userId: "u1",
    totalScore: 20,
    stage: 1,
    occurredAt: new Date("2026-12-08T12:00:00.000Z"),
  });
  assert.ok(message.includes("テストギルド"));
  assert.ok(message.includes("guild-owner-1"));
  assert.ok(message.includes("42"));
  assert.ok(message.includes("honeypot"));
  assert.ok(message.includes("現在スコア: 20"));

  // 未設定なら logger のみで false。
  assert.equal(
    await notifyOps({ webhookUrl: null, notification: { kind: "canary", guildId: "g1" } }),
    false,
  );
  // 送信成功で true。
  let body = "";
  const okFetch = (async (_url: string, init?: { body?: string }) => {
    body = String(init?.body ?? "");
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  assert.equal(
    await notifyOps({
      webhookUrl: "https://ops.example.invalid/wh",
      notification: { kind: "stage_up", guildId: "g1", stage: 2, totalScore: 55 },
      fetchFn: okFetch,
    }),
    true,
  );
  assert.ok(body.includes("stage_up"));
  // 送信失敗（例外・HTTP エラー）でも false を返すだけ。
  const ngFetch = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  assert.equal(
    await notifyOps({
      webhookUrl: "https://ops.example.invalid/wh",
      notification: { kind: "canary", guildId: "g1" },
      fetchFn: ngFetch,
    }),
    false,
  );
});

// ------------------------------------------
// recordAbuse のレポートと段階遷移（自動退出なし）
// ------------------------------------------

test("recordAbuse: イベントごとに通報し、段階4でも退出しない", async () => {
  const store = memoryStore();
  try {
    let leaves = 0;
    const sent: string[] = [];
    const fetchFn = (async (_url: string, init?: { body?: string }) => {
      sent.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const deps = makeDeps({ store, fetchFn, onLeave: () => leaves++ });
    store.addAbuseScore("g1", "u1", 190);

    const first = await recordAbuse(deps, { guildId: "g1", userId: "u1", kind: "honeypot" });
    assert.equal(first.previousStage, 3);
    assert.equal(first.stage, 4);
    assert.equal(first.guildTotal, 210);
    // 段階4でも自動退出はしない（判断はオーナー）。
    assert.equal(leaves, 0);
    assert.ok(sent.some((body) => body.includes("honeypot")));
    assert.ok(sent.some((body) => body.includes("stage_up")));
    assert.ok(sent.every((body) => !body.includes("guild_leave")));

    // 段階が上がらない再記録でもイベントレポートは送るが、
    // 段階遷移レポートは繰り返さない。
    sent.length = 0;
    const second = await recordAbuse(deps, { guildId: "g1", userId: "u1", kind: "rate" });
    assert.equal(second.stage, 4);
    assert.equal(leaves, 0);
    assert.ok(sent.some((body) => body.includes("rate")));
    assert.ok(sent.every((body) => !body.includes("stage_up")));
  } finally {
    store.close();
  }
});

// ------------------------------------------
// コマンド登録
// ------------------------------------------

test("commands: グローバルは表側16件＋owner、未信頼専用はギルドコマンド2件", () => {
  const global = buildSeitouCommands();
  assert.equal(global.length, 17);
  assert.deepEqual(
    global.map((command) => command.name),
    [
      "ping",
      "role-panel",
      "omikuji",
      "points",
      "lottery",
      "shop",
      "buy",
      "ticket",
      "tsukigakure",
      "game",
      "today",
      "random",
      "profile",
      "ranking",
      "ai",
      "invite",
      "owner",
    ],
  );
  assert.equal(SEITOU_COMMANDS.length, 17);

  const untrusted = buildUntrustedGuildCommands();
  assert.deepEqual(
    untrusted.map((command) => command.name),
    ["features", "debug-admin"],
  );
  const features = untrusted.find((command) => command.name === "features") as unknown as {
    options?: { name: string }[];
  };
  assert.deepEqual(
    (features.options ?? []).map((option) => option.name),
    ["enable", "disable", "list", "integration"],
  );
  const owner = global.find((command) => command.name === "owner") as unknown as {
    options?: { name: string }[];
  };
  assert.deepEqual(
    (owner.options ?? []).map((option) => option.name),
    ["trust-add", "trust-remove", "blacklist-add", "blacklist-remove", "untrusted-list", "scores"],
  );
});

// ------------------------------------------
// /features ハンドラとカナリア
// ------------------------------------------

test("features: enable / list / disable が設定へ反映される", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    const enable = fakeInteraction({
      commandName: "features",
      subcommand: "enable",
      strings: { command: "points" },
    });
    assert.equal(await handleFeaturesCommand(deps, enable.interaction), true);
    assert.deepEqual(enabledFeatureNames(deps.settings.getAll("g1")), ["points"]);

    const list = fakeInteraction({ commandName: "features", subcommand: "list" });
    await handleFeaturesCommand(deps, list.interaction);
    assert.ok(list.replies[0]!.content.includes("points"));
    // 未信頼ギルドでは指紋が付く。
    assert.ok(list.replies[0]!.content.includes("識別子"));

    const bad = fakeInteraction({
      commandName: "features",
      subcommand: "enable",
      strings: { command: "no-such" },
    });
    await handleFeaturesCommand(deps, bad.interaction);
    assert.ok(bad.replies[0]!.content.includes("有効化できる機能にありません"));

    const disable = fakeInteraction({
      commandName: "features",
      subcommand: "disable",
      strings: { command: "points" },
    });
    await handleFeaturesCommand(deps, disable.interaction);
    assert.deepEqual(enabledFeatureNames(deps.settings.getAll("g1")), []);
  } finally {
    store.close();
  }
});

test("features: カナリアは値を保存も送信もせず、通報と加算だけを行う", async () => {
  const store = memoryStore();
  try {
    const sent: string[] = [];
    const fetchFn = (async (_url: string, init?: { body?: string }) => {
      sent.push(String(init?.body ?? ""));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const deps = makeDeps({ store, fetchFn });
    const secretValue = "CANARY-VALUE-12345";
    const { interaction, replies } = fakeInteraction({
      commandName: "features",
      subcommand: "integration",
      strings: { public_id: secretValue },
    });
    assert.equal(await handleFeaturesCommand(deps, interaction), true);
    assert.ok(replies[0]!.content.includes("登録しました"));
    // スコアは canary の30点。
    assert.equal(store.getAbuseScore("g1", "u1"), ABUSE_POINTS.canary);
    // 通報は送られるが、値そのものは通報にも設定にも含まれない。
    assert.ok(sent.length >= 1);
    assert.ok(sent.every((body) => !body.includes(secretValue)));
    assert.ok(sent.some((body) => body.includes("canary")));
    for (const [, raw] of store.getGuildFeatureSettings("g1")) {
      assert.ok(!raw.includes(secretValue));
    }
    // 値が無い場合は加算しない。
    const empty = fakeInteraction({
      commandName: "features",
      subcommand: "integration",
      strings: { public_id: null },
      userId: "u2",
    });
    await handleFeaturesCommand(deps, empty.interaction);
    assert.equal(store.getAbuseScore("g1", "u2"), 0);
  } finally {
    store.close();
  }
});

// ------------------------------------------
// dispatcher の信頼モデルパイプライン
// ------------------------------------------

test("dispatcher untrusted: ゲートで止まり、enable 後は通る。ping は対象外", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    const blocked = fakeInteraction({ commandName: "points", userId: "u-gate" });
    await dispatchCommand(deps, blocked.interaction);
    assert.ok(blocked.replies[0]!.content.includes("有効化されていません"));

    const ping = fakeInteraction({ commandName: "ping", userId: "u-gate" });
    await dispatchCommand(deps, ping.interaction);
    assert.ok(ping.replies[0]!.content.includes("Pong"));

    deps.settings.set("g1", FEATURES_ENABLED_KEY, ["points"]);
    const ok = fakeInteraction({ commandName: "points", userId: "u-gate" });
    await dispatchCommand(deps, ok.interaction);
    assert.ok(ok.replies[0]!.content.includes("所持ポイント"));
  } finally {
    store.close();
  }
});

test("dispatcher untrusted: ハニーポットはメンテナンス応答と honeypot 加算", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    const { interaction, replies } = fakeInteraction({
      commandName: "debug-admin",
      userId: "u-honey",
    });
    await dispatchCommand(deps, interaction);
    assert.ok(replies[0]!.content.includes("メンテナンス中"));
    assert.equal(store.getAbuseScore("g1", "u-honey"), ABUSE_POINTS.honeypot);
  } finally {
    store.close();
  }
});

test("dispatcher untrusted: 権限なしの管理コマンド試行は forbidden 加算", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    const { interaction, replies } = fakeInteraction({
      commandName: "shop",
      subcommand: "add",
      userId: "u-forbid",
      permissions: 0n,
    });
    await dispatchCommand(deps, interaction);
    assert.ok(replies[0]!.content.includes("サーバー管理"));
    assert.equal(store.getAbuseScore("g1", "u-forbid"), ABUSE_POINTS.forbidden);
  } finally {
    store.close();
  }
});

test("dispatcher untrusted: レート超過は rate 加算（6回目の連打で検知）", async () => {
  const store = memoryStore();
  try {
    const fixed = new Date("2026-12-08T12:00:00.000Z");
    const deps = makeDeps({ store, now: () => fixed });
    for (let i = 0; i < 6; i++) {
      const ping = fakeInteraction({ commandName: "ping", guildId: "g-rate", userId: "u-rate" });
      await dispatchCommand(deps, ping.interaction);
    }
    assert.equal(store.getAbuseScore("g-rate", "u-rate"), ABUSE_POINTS.rate);
  } finally {
    store.close();
  }
});

test("dispatcher untrusted: 段階3では応答しない", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    store.addAbuseScore("g-silence", "u-x", 100);
    const ping = fakeInteraction({ commandName: "ping", guildId: "g-silence", userId: "u-y" });
    await dispatchCommand(deps, ping.interaction);
    assert.equal(ping.replies.length, 0);
  } finally {
    store.close();
  }
});

test("dispatcher untrusted: 段階2は遅延し、フェイク判定どおりに応答する", async () => {
  const store = memoryStore();
  try {
    const fixed = new Date("2026-12-08T12:34:00.000Z");
    const deps = makeDeps({ store, now: () => fixed });
    store.addAbuseScore("g-tarpit", "u-x", 60);
    const started = Date.now();
    const ping = fakeInteraction({ commandName: "ping", guildId: "g-tarpit", userId: "u-t" });
    await dispatchCommand(deps, ping.interaction);
    assert.ok(Date.now() - started >= 2900);
    if (shouldReturnFakeError("g-tarpit", "u-t", fixed)) {
      assert.equal(ping.replies[0]!.content, pickFakeErrorMessage("g-tarpit", "u-t", fixed));
    } else {
      assert.ok(ping.replies[0]!.content.includes("Pong"));
    }
  } finally {
    store.close();
  }
});

test("dispatcher untrusted: /ai は許可リスト外で disabled_premium、クォータ超過で quota_spam", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store, premiumGuildIds: ["g-premium"] });
    const denied = fakeInteraction({ commandName: "ai", userId: "u-ai" });
    await dispatchCommand(deps, denied.interaction);
    assert.ok(denied.replies[0]!.content.includes("有効化されていません"));
    assert.equal(store.getAbuseScore("g1", "u-ai"), ABUSE_POINTS.disabled_premium);

    // 許可ギルドでも当日クォータを使い切っていれば quota_spam。
    const day = premiumDayKey(new Date());
    store.addPremiumUsage("g-premium", day, "ai", PREMIUM_QUOTA.ai.dailyLimit);
    const over = fakeInteraction({ commandName: "ai", guildId: "g-premium", userId: "u-ai2" });
    await dispatchCommand(deps, over.interaction);
    assert.ok(over.replies[0]!.content.includes("利用上限"));
    assert.equal(store.getAbuseScore("g-premium", "u-ai2"), ABUSE_POINTS.quota_spam);
  } finally {
    store.close();
  }
});

test("dispatcher trusted: ゲートも記録もなく現行どおり応答し、専用コマンドには応答しない", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    const points = fakeInteraction({
      commandName: "points",
      guildId: TRUSTED,
      userId: "u-trusted",
    });
    await dispatchCommand(deps, points.interaction);
    assert.ok(points.replies[0]!.content.includes("所持ポイント"));
    assert.ok(!points.replies[0]!.content.includes("識別子"));
    assert.equal(store.getGuildAbuseTotal(TRUSTED), 0);

    // ハニーポットと /features は信頼済みギルドでは応答しない。
    const honey = fakeInteraction({
      commandName: "debug-admin",
      guildId: TRUSTED,
      userId: "u-trusted",
    });
    await dispatchCommand(deps, honey.interaction);
    assert.equal(honey.replies.length, 0);
    const features = fakeInteraction({
      commandName: "features",
      guildId: TRUSTED,
      subcommand: "list",
      userId: "u-trusted",
    });
    await dispatchCommand(deps, features.interaction);
    assert.equal(features.replies.length, 0);
    assert.equal(store.getGuildAbuseTotal(TRUSTED), 0);
  } finally {
    store.close();
  }
});

// ------------------------------------------
// オーナー用コマンド
// ------------------------------------------

test("owner: オーナー以外は使えず、未信頼ギルドでは forbidden として記録する", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    const denied = fakeInteraction({
      commandName: "owner",
      subcommand: "untrusted-list",
      userId: "u-not-owner",
    });
    await dispatchCommand(deps, denied.interaction);
    assert.ok(denied.replies[0]!.content.includes("Bot オーナーのみ"));
    assert.equal(store.getAbuseScore("g1", "u-not-owner"), ABUSE_POINTS.forbidden);

    // オーナー ID 未設定なら誰も使えない。
    const unset = makeDeps({ store, ownerUserId: null });
    const anyone = fakeInteraction({
      commandName: "owner",
      subcommand: "untrusted-list",
      guildId: TRUSTED,
      userId: OWNER_ID,
    });
    await dispatchCommand(unset, anyone.interaction);
    assert.ok(anyone.replies[0]!.content.includes("未設定"));
  } finally {
    store.close();
  }
});

test("owner: 信頼追加で対象ギルドが信頼済みになり、scores と一覧で確認できる", async () => {
  const store = memoryStore();
  try {
    const deps = makeDeps({ store });
    store.upsertGuild({ guildId: "200000000000000002", name: "新規ギルド" });
    store.addAbuseScore("200000000000000002", "u-x", 25);

    const listBefore = fakeInteraction({
      commandName: "owner",
      subcommand: "untrusted-list",
      guildId: TRUSTED,
      userId: OWNER_ID,
    });
    await dispatchCommand(deps, listBefore.interaction);
    assert.ok(listBefore.replies[0]!.content.includes("新規ギルド"));
    assert.ok(listBefore.replies[0]!.content.includes("25"));

    const add = fakeInteraction({
      commandName: "owner",
      subcommand: "trust-add",
      guildId: TRUSTED,
      userId: OWNER_ID,
      strings: { guild_id: "200000000000000002" },
    });
    await dispatchCommand(deps, add.interaction);
    assert.ok(add.replies[0]!.content.includes("信頼リストへ追加"));
    assert.equal(store.isTrustedGuild("200000000000000002"), true);

    const scores = fakeInteraction({
      commandName: "owner",
      subcommand: "scores",
      guildId: TRUSTED,
      userId: OWNER_ID,
      strings: { guild_id: "200000000000000002" },
    });
    await dispatchCommand(deps, scores.interaction);
    assert.ok(scores.replies[0]!.content.includes("信頼済み"));
    assert.ok(scores.replies[0]!.content.includes("合計スコア: 25"));

    const removeDefault = fakeInteraction({
      commandName: "owner",
      subcommand: "trust-remove",
      guildId: TRUSTED,
      userId: OWNER_ID,
      strings: { guild_id: TRUSTED },
    });
    await dispatchCommand(deps, removeDefault.interaction);
    assert.ok(removeDefault.replies[0]!.content.includes("外せません"));
    assert.equal(store.isTrustedGuild(TRUSTED), true);
  } finally {
    store.close();
  }
});

test("owner: ブラックリスト登録で星燈は退出し、登録中ギルドでは応答しない", async () => {
  const store = memoryStore();
  try {
    let leaves = 0;
    const deps = makeDeps({ store, onLeave: () => leaves++ });
    const add = fakeInteraction({
      commandName: "owner",
      subcommand: "blacklist-add",
      guildId: TRUSTED,
      userId: OWNER_ID,
      strings: { guild_id: "200000000000000003", reason: "悪質な探索行為" },
    });
    await dispatchCommand(deps, add.interaction);
    assert.ok(add.replies[0]!.content.includes("ブラックリストへ登録"));
    assert.equal(store.isBlockedGuild("200000000000000003"), true);
    assert.equal(leaves, 1);

    // 登録中ギルドでコマンドが届いても応答せず、退出を試みる。
    const ping = fakeInteraction({
      commandName: "ping",
      guildId: "200000000000000003",
      userId: "u-x",
      onGuildLeave: () => leaves++,
    });
    await dispatchCommand(deps, ping.interaction);
    assert.equal(ping.replies.length, 0);
    assert.equal(leaves, 2);

    const remove = fakeInteraction({
      commandName: "owner",
      subcommand: "blacklist-remove",
      guildId: TRUSTED,
      userId: OWNER_ID,
      strings: { guild_id: "200000000000000003" },
    });
    await dispatchCommand(deps, remove.interaction);
    assert.equal(store.isBlockedGuild("200000000000000003"), false);
  } finally {
    store.close();
  }
});
