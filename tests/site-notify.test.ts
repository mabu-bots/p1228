// ==========================================
// 🧪 サイト通知ポーラー（月結）のテスト
// ==========================================
import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db/index.js";
import {
  fetchSiteNotifyPage,
  formatSiteNotification,
  pollSiteNotifyKind,
  type SiteNotificationItem,
  type SiteNotifyDeps,
} from "../src/tsuyu/site-notify.js";

function item(id: number): SiteNotificationItem {
  return {
    id,
    number: `A-${id}`,
    displayName: `user${id}`,
    summary: "概要",
    createdAt: "2026-12-02T00:00:00Z",
  };
}

function fakeDeps(pages: Map<number, { items: SiteNotificationItem[]; latestId: number }>) {
  const cursors = new Map<string, number>();
  const notified: SiteNotificationItem[] = [];
  const deps: SiteNotifyDeps = {
    fetchPage: async (_kind, after) => {
      const page = pages.get(after);
      if (page === undefined) throw new Error(`unexpected after=${after}`);
      return page;
    },
    getCursor: (kind) => cursors.get(kind) ?? null,
    setCursor: (kind, lastId) => void cursors.set(kind, lastId),
    notify: async (_kind, it) => void notified.push(it),
  };
  return { deps, cursors, notified };
}

test("cursor accessors round-trip through the store", () => {
  const store = openDatabase({ path: ":memory:" });
  try {
    assert.equal(store.getSiteNotifyCursor("application"), null);
    store.setSiteNotifyCursor("application", 42);
    assert.equal(store.getSiteNotifyCursor("application"), 42);
    store.setSiteNotifyCursor("application", 43);
    assert.equal(store.getSiteNotifyCursor("application"), 43);
    assert.equal(store.getSiteNotifyCursor("contact"), null);
  } finally {
    store.close();
  }
});

test("first poll initializes the cursor without notifying", async () => {
  const { deps, cursors, notified } = fakeDeps(
    new Map([[0, { items: [item(1), item(2)], latestId: 2 }]]),
  );
  const outcome = await pollSiteNotifyKind(deps, "application");
  assert.equal(outcome.initialized, true);
  assert.equal(outcome.notified, 0);
  assert.equal(notified.length, 0);
  assert.equal(cursors.get("application"), 2);
});

test("subsequent poll notifies new items in order and advances the cursor", async () => {
  const { deps, cursors, notified } = fakeDeps(
    new Map([
      [0, { items: [], latestId: 2 }],
      [2, { items: [item(4), item(3)], latestId: 4 }],
    ]),
  );
  await pollSiteNotifyKind(deps, "application");
  const outcome = await pollSiteNotifyKind(deps, "application");
  assert.equal(outcome.notified, 2);
  assert.deepEqual(
    notified.map((i) => i.id),
    [3, 4],
  );
  assert.equal(cursors.get("application"), 4);
});

test("a notify failure stops the batch at the last success", async () => {
  const { deps, cursors } = fakeDeps(
    new Map([
      [0, { items: [], latestId: 1 }],
      [1, { items: [item(2), item(3)], latestId: 3 }],
    ]),
  );
  await pollSiteNotifyKind(deps, "contact");
  deps.notify = async (_kind, it) => {
    if (it.id === 3) throw new Error("send failed");
  };
  await assert.rejects(() => pollSiteNotifyKind(deps, "contact"), /send failed/);
  assert.equal(cursors.get("contact"), 2);
});

test("a fetch failure leaves the cursor untouched", async () => {
  const { deps, cursors } = fakeDeps(new Map());
  cursors.set("application", 7);
  await assert.rejects(() => pollSiteNotifyKind(deps, "application"), /unexpected after=7/);
  assert.equal(cursors.get("application"), 7);
});

test("fetchSiteNotifyPage sends the bearer secret and parses the page", async () => {
  let seenUrl = "";
  let seenAuth: string | null = null;
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    seenUrl = String(url);
    seenAuth = new Headers(init?.headers).get("authorization");
    return new Response(
      JSON.stringify({ items: [item(5)], latestId: 5 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const page = await fetchSiteNotifyPage("https://example.com", "s3cret", "contact", 4, fakeFetch);
  assert.equal(seenUrl, "https://example.com/api/integration/notifications?kind=contact&after=4");
  assert.equal(seenAuth, "Bearer s3cret");
  assert.equal(page.latestId, 5);
  assert.equal(page.items[0]?.id, 5);
});

test("fetchSiteNotifyPage rejects non-200 and malformed bodies", async () => {
  const notOk = (async () =>
    new Response("nope", { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(
    () => fetchSiteNotifyPage("https://example.com", "s", "application", 0, notOk),
    /503/,
  );
  const malformed = (async () =>
    new Response(JSON.stringify({ items: [{ id: "x" }], latestId: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
  await assert.rejects(
    () => fetchSiteNotifyPage("https://example.com", "s", "application", 0, malformed),
    /形式が不正/,
  );
});

test("formatSiteNotification covers both kinds", () => {
  const app = formatSiteNotification("application", item(1));
  assert.match(app.title, /参加申請/);
  assert.equal(app.fields[0]?.value, "A-1");
  const contact = formatSiteNotification("contact", item(2));
  assert.match(contact.title, /お問い合わせ/);
  assert.equal(contact.fields[1]?.value, "user2");
});
