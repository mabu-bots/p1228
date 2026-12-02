// ==========================================
// 📮 公式サイト通知ポーラー（月結）
// ==========================================
// 📮 公式サイト（Yanagi）の連携 API を定期確認し、新規の参加申請・
// お問い合わせを運営チャンネルへ通知する。承認・却下などの操作は
// 行わない（通知専用。2026-12-02 のユーザー決定）。
//
// 🔌 接続契約（サイト側はこの契約で実装する）:
//   GET {base}/api/integration/notifications?kind=<kind>&after=<id>
//   Authorization: Bearer <共有シークレット>
//   → 200 { "items": [...], "latestId": <number> }
//   items は id 昇順。各 item は { id, number, displayName, summary,
//   createdAt }。latestId はその種別の現在の最大 id（新着が無い
//   ときのカーソル初期化に使う）。
//
// 📌 初回（カーソル未保存）は既存分を通知せず、latestId へ合わせて
// 開始する。通知は1件ごとにカーソルを進めるため、途中で失敗して
// も再送は失敗分だけで済む。取得自体の失敗ではカーソルを進めない。

import { logger } from "../logger.js";

// ------------------------------------------
// 📮 型
// ------------------------------------------

export type SiteNotifyKind = "application" | "contact";

export const SITE_NOTIFY_KINDS: readonly SiteNotifyKind[] = ["application", "contact"];

export interface SiteNotificationItem {
  id: number;
  // 📌 申請番号 / 問い合わせ番号（サイト側の人間向け識別子）
  number: string;
  displayName: string;
  // 📌 種別固有の1行要約（申請: 関係性など / 問い合わせ: カテゴリ）
  summary: string;
  createdAt: string;
}

export interface SiteNotifyPage {
  items: SiteNotificationItem[];
  latestId: number;
}

export interface SiteNotifyDeps {
  fetchPage: (kind: SiteNotifyKind, after: number) => Promise<SiteNotifyPage>;
  getCursor: (kind: SiteNotifyKind) => number | null;
  setCursor: (kind: SiteNotifyKind, lastId: number) => void;
  notify: (kind: SiteNotifyKind, item: SiteNotificationItem) => Promise<void>;
}

// ------------------------------------------
// 🔌 サイト API クライアント
// ------------------------------------------

// 🔌 連携 API から1ページ取得する。形が崩れていたら例外にする
// （カーソルを進めず次回に再試行させるため）。
export async function fetchSiteNotifyPage(
  baseUrl: string,
  secret: string,
  kind: SiteNotifyKind,
  after: number,
  fetchFn: typeof fetch = fetch,
): Promise<SiteNotifyPage> {
  const url = `${baseUrl}/api/integration/notifications?kind=${kind}&after=${after}`;
  const res = await fetchFn(url, {
    headers: { authorization: `Bearer ${secret}` },
  });
  if (!res.ok) {
    throw new Error(`サイト連携 API が ${res.status} を返しました（kind=${kind}）`);
  }
  const data = (await res.json()) as Partial<SiteNotifyPage>;
  if (!Array.isArray(data.items) || typeof data.latestId !== "number") {
    throw new Error(`サイト連携 API の応答形式が不正です（kind=${kind}）`);
  }
  for (const item of data.items) {
    if (
      typeof item?.id !== "number" ||
      typeof item?.number !== "string" ||
      typeof item?.displayName !== "string" ||
      typeof item?.summary !== "string" ||
      typeof item?.createdAt !== "string"
    ) {
      throw new Error(`サイト連携 API の item 形式が不正です（kind=${kind}）`);
    }
  }
  return { items: data.items, latestId: data.latestId };
}

// ------------------------------------------
// 📮 ポーリング本体
// ------------------------------------------

export interface PollOutcome {
  notified: number;
  initialized: boolean;
}

// 📮 1種別分を確認する。初回は初期化のみ（通知しない）。
export async function pollSiteNotifyKind(
  deps: SiteNotifyDeps,
  kind: SiteNotifyKind,
): Promise<PollOutcome> {
  const cursor = deps.getCursor(kind);
  const page = await deps.fetchPage(kind, cursor ?? 0);
  if (cursor === null) {
    deps.setCursor(kind, page.latestId);
    logger.info("site_notify_cursor_initialized", { kind, latest_id: page.latestId });
    return { notified: 0, initialized: true };
  }
  const pending = [...page.items]
    .filter((item) => item.id > cursor)
    .sort((a, b) => a.id - b.id);
  let notified = 0;
  for (const item of pending) {
    await deps.notify(kind, item);
    deps.setCursor(kind, item.id);
    notified += 1;
  }
  return { notified, initialized: false };
}

// 📮 全種別を確認する。1種別の失敗で他種別を止めない。
export async function pollSiteNotifications(deps: SiteNotifyDeps): Promise<void> {
  for (const kind of SITE_NOTIFY_KINDS) {
    try {
      const outcome = await pollSiteNotifyKind(deps, kind);
      if (outcome.notified > 0) {
        logger.info("site_notify_sent", { kind, count: outcome.notified });
      }
    } catch (error) {
      logger.warn("site_notify_poll_failed", {
        kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// ------------------------------------------
// 🕐 定期実行
// ------------------------------------------

export class SiteNotifyPoller {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly deps: SiteNotifyDeps,
    private readonly intervalSeconds: number,
  ) {}

  start(): void {
    if (this.timer !== null) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalSeconds * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // 📮 重なり防止付きで1回回す（テストからも直接呼べる）。
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await pollSiteNotifications(this.deps);
    } finally {
      this.running = false;
    }
  }
}

// ------------------------------------------
// 🖨️ 通知の整形
// ------------------------------------------

export interface SiteNotifyMessage {
  title: string;
  fields: { name: string; value: string }[];
}

// 🖨️ 通知1件を Discord 埋め込み用の素データへ整形する。
export function formatSiteNotification(
  kind: SiteNotifyKind,
  item: SiteNotificationItem,
): SiteNotifyMessage {
  if (kind === "application") {
    return {
      title: "📮 新しい参加申請が届きました",
      fields: [
        { name: "申請番号", value: item.number },
        { name: "申請者", value: item.displayName },
        { name: "概要", value: item.summary },
        { name: "受付日時", value: item.createdAt },
      ],
    };
  }
  return {
    title: "📩 新しいお問い合わせが届きました",
    fields: [
      { name: "問い合わせ番号", value: item.number },
      { name: "送信者", value: item.displayName },
      { name: "概要", value: item.summary },
      { name: "受付日時", value: item.createdAt },
    ],
  };
}
