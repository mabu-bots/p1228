// ==========================================
// 招待リンクのパネル（星燈側ハンドラ）のテスト
// ==========================================
// 移植元 invite-tracker-bot の tests/buttons.test.ts の検証を
// p1228 側の型へ移した。customId の組み立てと解釈、パネルの
// 出し分け（未作成 / 作成済み / 作り直し確認）が崩れないことを固定する。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPanel,
  buildPlacedPanel,
  inviteButtonId,
  parseInviteButtonId,
  parsePlacedPanelButtonId,
  placedPanelButtonId,
} from "../src/seitou/invite-handler.js";
import type { InviteLinkRecord } from "../src/db/invites.js";

const link: InviteLinkRecord = {
  guildId: "g1",
  code: "abc123",
  ownerId: "u1",
  channelId: "c9",
  createdAt: 1700000000000,
};

test("inviteButtonId と parseInviteButtonId は往復できる", () => {
  for (const action of ["create", "regen", "regen-confirm", "cancel"] as const) {
    const id = inviteButtonId(action, "u1", "c2");
    assert.deepEqual(parseInviteButtonId(id), {
      action,
      ownerId: "u1",
      channelId: "c2",
    });
  }
});

test("parseInviteButtonId: 形式違いは null", () => {
  assert.equal(parseInviteButtonId("rsvp:yes:g1:u1"), null);
  assert.equal(parseInviteButtonId("invite:unknown:u1:c2"), null);
  assert.equal(parseInviteButtonId("invite:create:u1"), null);
  assert.equal(parseInviteButtonId("invite:create::c2"), null);
});

// パネルのボタン customId をすべて取り出す。
function buttonIds(view: ReturnType<typeof buildPanel>): string[] {
  return view.components.flatMap((row) =>
    row.components.map((b) => (b.toJSON() as { custom_id?: string }).custom_id ?? ""),
  );
}

test("buildPanel: リンク未作成なら作成ボタンを出す", () => {
  const view = buildPanel({ link: null, ownerId: "u1", channelId: "c2" });
  assert.deepEqual(buttonIds(view), ["invite:create:u1:c2"]);
});

test("buildPanel: リンク作成済みなら作り直しボタンを出す", () => {
  const view = buildPanel({ link, ownerId: "u1", channelId: "c2" });
  assert.deepEqual(buttonIds(view), ["invite:regen:u1:c2"]);
  assert.ok(view.content.includes("discord.gg/abc123"));
});

test("buildPanel: 作り直し確認では確定とキャンセルの2ボタンを出す", () => {
  const view = buildPanel({
    link,
    ownerId: "u1",
    channelId: "c2",
    confirmingRegen: true,
  });
  assert.deepEqual(buttonIds(view), ["invite:regen-confirm:u1:c2", "invite:cancel:u1:c2"]);
});

test("設置パネル: ボタンは作成と確認・作り直しの2つで、customId が往復できる", () => {
  const panel = buildPlacedPanel();
  const ids = panel.components.flatMap((row) =>
    row.components.map((b) => (b.toJSON() as { custom_id?: string }).custom_id ?? ""),
  );
  assert.deepEqual(ids, ["invitepanel:create", "invitepanel:open"]);
  assert.deepEqual(parsePlacedPanelButtonId(placedPanelButtonId("create")), {
    action: "create",
  });
  assert.deepEqual(parsePlacedPanelButtonId(placedPanelButtonId("open")), {
    action: "open",
  });
  // 個人パネルの customId と混同しない。
  assert.equal(parsePlacedPanelButtonId("invite:create:u1:c2"), null);
  assert.equal(parseInviteButtonId("invitepanel:create"), null);
  assert.equal(parsePlacedPanelButtonId("invitepanel:unknown"), null);
});
