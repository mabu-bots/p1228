// ==========================================
// 招待リンク追跡テスト: 純粋ロジックと DB アクセサ
// ==========================================
// 移植元 invite-tracker-bot の tests/invites.test.ts の検証を
// p1228 側の型へ移し、DB アクセサ（:memory: DB）の検証を足した。

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase, type Store } from "../src/db/index.js";
import type { InviteJoinRecord, InviteLinkRecord } from "../src/db/invites.js";
import {
  computeRanking,
  computeStats,
  findUsedInvite,
  inviteCreatedNotice,
  resolveInviterId,
  type InviteSnapshotEntry,
} from "../src/seitou/invite.js";

// ------------------------------------------
// 純粋ロジックのフィクスチャ
// ------------------------------------------

function entry(code: string, uses: number, inviterId: string | null = "bot"): InviteSnapshotEntry {
  return { code, uses, inviterId, channelId: "c1" };
}

function snapshot(...entries: InviteSnapshotEntry[]): Map<string, InviteSnapshotEntry> {
  return new Map(entries.map((e) => [e.code, e]));
}

function join(
  memberId: string,
  inviterId: string | null,
  leftAt: number | null = null,
  guildId = "g1",
): InviteJoinRecord {
  return {
    id: `j-${memberId}-${Math.random()}`,
    guildId,
    memberId,
    code: "abc",
    inviterId,
    joinedAt: 1000,
    leftAt,
  };
}

// ------------------------------------------
// findUsedInvite
// ------------------------------------------

test("findUsedInvite: 使用回数が増えたリンクを返す", () => {
  const before = snapshot(entry("aaa", 3), entry("bbb", 1));
  const after = snapshot(entry("aaa", 3), entry("bbb", 2));
  assert.equal(findUsedInvite(before, after)?.code, "bbb");
});

test("findUsedInvite: 変化が無ければ null", () => {
  const before = snapshot(entry("aaa", 3));
  const after = snapshot(entry("aaa", 3));
  assert.equal(findUsedInvite(before, after), null);
});

test("findUsedInvite: 新規リンクが使われた場合も検出する", () => {
  const before = snapshot(entry("aaa", 3));
  const after = snapshot(entry("aaa", 3), entry("ccc", 1));
  assert.equal(findUsedInvite(before, after)?.code, "ccc");
});

test("findUsedInvite: 複数増えた場合は増加分が最大のものを返す", () => {
  const before = snapshot(entry("aaa", 0), entry("bbb", 0));
  const after = snapshot(entry("aaa", 1), entry("bbb", 3));
  assert.equal(findUsedInvite(before, after)?.code, "bbb");
});

// ------------------------------------------
// resolveInviterId / inviteCreatedNotice
// ------------------------------------------

test("resolveInviterId: 対応表にあるリンクは持ち主が招待者", () => {
  const links: InviteLinkRecord[] = [
    { guildId: "g1", code: "abc", ownerId: "owner1", channelId: "c1", createdAt: 0 },
  ];
  assert.equal(resolveInviterId(entry("abc", 5, "bot"), links), "owner1");
});

test("resolveInviterId: 対応表に無いリンクは Discord 上の作成者", () => {
  assert.equal(resolveInviterId(entry("xyz", 5, "user9"), []), "user9");
  assert.equal(resolveInviterId(entry("xyz", 5, null), []), null);
});

test("inviteCreatedNotice: メンバー作成は通知対象、Bot 作成は対象外", () => {
  assert.deepEqual(inviteCreatedNotice(entry("aaa", 0, "user1"), "bot"), {
    creatorId: "user1",
  });
  // Bot が代行生成したリンクは生成側が通知するため対象外
  assert.equal(inviteCreatedNotice(entry("aaa", 0, "bot"), "bot"), null);
  // 作成者不明なら通知しない
  assert.equal(inviteCreatedNotice(entry("aaa", 0, null), "bot"), null);
});

// ------------------------------------------
// computeStats / computeRanking
// ------------------------------------------

test("computeStats: 累計・在籍中・退出を分けて数える", () => {
  const joins = [
    join("m1", "u1"),
    join("m2", "u1"),
    join("m3", "u1", 2000),
    join("m4", "u2"),
    join("m5", "u1", null, "g2"),
  ];
  assert.deepEqual(computeStats(joins, "g1", "u1"), { total: 3, active: 2, left: 1 });
  assert.deepEqual(computeStats(joins, "g1", "nobody"), { total: 0, active: 0, left: 0 });
});

test("computeRanking: 在籍中の多い順、同数なら累計の多い順", () => {
  const joins = [
    join("m1", "u1"),
    join("m2", "u1", 2000),
    join("m3", "u1", 2000),
    join("m4", "u2"),
    join("m5", "u2"),
    join("m6", null),
  ];
  const ranking = computeRanking(joins, "g1");
  assert.deepEqual(
    ranking.map((r) => r.userId),
    ["u2", "u1"],
  );
  assert.equal(ranking[0]?.active, 2);
  assert.equal(ranking[1]?.total, 3);
});

test("computeRanking: limit で件数を絞る", () => {
  const joins = [join("m1", "u1"), join("m2", "u2"), join("m3", "u3")];
  assert.equal(computeRanking(joins, "g1", 2).length, 2);
});

// ------------------------------------------
// DB アクセサ
// ------------------------------------------

function withStore(fn: (store: Store) => void): void {
  const store = openDatabase({ path: ":memory:" });
  try {
    fn(store);
  } finally {
    store.close();
  }
}

function makeJoin(
  id: string,
  memberId: string,
  joinedAt: number,
  guildId = "g1",
  leftAt: number | null = null,
): InviteJoinRecord {
  return { id, guildId, memberId, code: "abc", inviterId: "u1", joinedAt, leftAt };
}

test("招待リンクの登録・取得・上書き・削除ができる", () => {
  withStore((store) => {
    const link: InviteLinkRecord = {
      guildId: "g1",
      code: "abc",
      ownerId: "u1",
      channelId: "c1",
      createdAt: 1_760_000_000_123,
    };
    store.addInviteLink(link);
    // epoch ミリ秒と DB の固定幅 UTC 文字列が往復すること
    assert.deepEqual(store.getInviteLinkByOwner("g1", "u1"), link);
    assert.deepEqual(store.getInviteLinkByCode("g1", "abc"), link);
    assert.equal(store.getInviteLinkByOwner("g1", "u2"), null);
    assert.equal(store.getInviteLinkByCode("g1", "missing"), null);
    assert.equal(store.getInviteLinkByCode("g2", "abc"), null);

    // 同じ (guild_id, code) の登録は upsert になる
    store.addInviteLink({ ...link, ownerId: "u2", channelId: "c2" });
    assert.equal(store.listInviteLinks("g1").length, 1);
    assert.equal(store.getInviteLinkByCode("g1", "abc")?.ownerId, "u2");
    assert.equal(store.getInviteLinkByOwner("g1", "u1"), null);

    store.addInviteLink({ ...link, code: "xyz", ownerId: "u3" });
    assert.equal(store.listInviteLinks("g1").length, 2);
    assert.equal(store.listInviteLinks("g2").length, 0);

    assert.equal(store.removeInviteLink("g1", "abc"), true);
    assert.equal(store.removeInviteLink("g1", "abc"), false);
    assert.equal(store.getInviteLinkByCode("g1", "abc"), null);
  });
});

test("参加記録と closeInviteJoin で最新の未退出記録が閉じる", () => {
  withStore((store) => {
    store.recordInviteJoin(makeJoin("j1", "m1", 1000));
    store.recordInviteJoin(makeJoin("j2", "m1", 2000));
    store.recordInviteJoin(makeJoin("j3", "m2", 3000, "g2"));

    const closed = store.closeInviteJoin("g1", "m1", 5000);
    // 直近の参加記録（j2）が閉じられる
    assert.equal(closed?.id, "j2");
    assert.equal(closed?.leftAt, 5000);

    const joins = store.listInviteJoins("g1");
    assert.deepEqual(
      joins.map((j) => j.id),
      ["j1", "j2"],
    );
    assert.equal(joins[0]?.leftAt, null);
    assert.equal(joins[1]?.leftAt, 5000);
    // 他ギルドの記録には触れない
    assert.equal(store.listInviteJoins("g2")[0]?.leftAt, null);

    // 次の退出では残っている j1 が閉じる
    assert.equal(store.closeInviteJoin("g1", "m1", 6000)?.id, "j1");
    // 未退出の記録が無ければ null
    assert.equal(store.closeInviteJoin("g1", "m1", 7000), null);
    assert.equal(store.closeInviteJoin("g1", "nobody", 7000), null);
  });
});

test("recentInviteJoins は joined_at 降順で limit 件を返す", () => {
  withStore((store) => {
    store.recordInviteJoin(makeJoin("j1", "m1", 1000));
    store.recordInviteJoin(makeJoin("j2", "m2", 3000));
    store.recordInviteJoin(makeJoin("j3", "m3", 2000));
    assert.deepEqual(
      store.recentInviteJoins("g1", 2).map((j) => j.id),
      ["j2", "j3"],
    );
    assert.deepEqual(
      store.recentInviteJoins("g1", 10).map((j) => j.id),
      ["j2", "j3", "j1"],
    );
    assert.deepEqual(store.recentInviteJoins("g2", 10), []);
  });
});

test("参加記録の間引き: 退出済みの古い記録から先に落とす", () => {
  withStore((store) => {
    // 上限 5,000 件ちょうどまで入れる。先頭の10件は退出済みにする
    for (let i = 0; i < 5000; i++) {
      store.recordInviteJoin(makeJoin(`j${i}`, `m${i}`, 1000 + i, "g1", i < 10 ? 9000 : null));
    }
    assert.equal(store.listInviteJoins("g1").length, 5000);
    // 1件足すと、退出済みで最も古い j0 が落ちて上限に戻る
    store.recordInviteJoin(makeJoin("j5000", "m5000", 1000 + 5000));
    const joins = store.listInviteJoins("g1");
    assert.equal(joins.length, 5000);
    assert.equal(
      joins.some((j) => j.id === "j0"),
      false,
    );
    assert.equal(
      joins.some((j) => j.id === "j1"),
      true,
    );
    assert.equal(
      joins.some((j) => j.id === "j5000"),
      true,
    );
  });
});

test("参加記録の間引き: 退出済みが無ければ最も古い記録から落とす", () => {
  withStore((store) => {
    for (let i = 0; i < 5001; i++) {
      store.recordInviteJoin(makeJoin(`j${i}`, `m${i}`, 1000 + i));
    }
    const joins = store.listInviteJoins("g1");
    assert.equal(joins.length, 5000);
    assert.equal(
      joins.some((j) => j.id === "j0"),
      false,
    );
    assert.equal(joins[0]?.id, "j1");
  });
});
