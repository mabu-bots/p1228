// ==========================================
// 監査ログ用のメッセージメタデータと本文キャッシュ
// ==========================================
// 削除・編集ログに本文（変更前後）を付けるため、裏方 Bot が
// 受信した直近メッセージをインメモリで保持する純粋ロジック。
// 永続化はしない。全メッセージの常時保存・常時転送は行わず、
// あくまで削除・編集が起きたときに、そのメッセージがキャッシュ
// に残っている場合だけ本文をログへ付ける（DESIGN の判断記録
// 「2026-12-07: チャットログの補完」を参照）。
// 容量（件数）と保持期間（TTL）で有界化し、本文は保存時点で
// 切り詰めるため、メモリ使用量も上限を持つ。

import { truncateToCodePoints } from "./shared.js";

// ------------------------------------------
// 型と定数
// ------------------------------------------

export interface CachedMessage {
  guildId: string;
  channelId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  // 保存時点で切り詰め済みの本文（空文字は空投稿・添付のみ等）
  content: string;
  attachmentCount: number;
  cachedAt: number;
}

export interface MessageCacheOptions {
  // 保持する最大件数（既定 2,000 件）
  maxEntries?: number;
  // 保持期間ミリ秒（既定 24 時間）
  ttlMs?: number;
  // 1件あたりの本文の最大コードポイント数（既定 1,000）
  maxContentLength?: number;
  // テスト用の時計差し替え
  now?: () => number;
}

export const MESSAGE_CACHE_DEFAULTS = {
  maxEntries: 2000,
  ttlMs: 24 * 60 * 60 * 1000,
  maxContentLength: 1000,
} as const;

// ログ本文へ付けるときの抜粋の最大コードポイント数。
export const LOG_EXCERPT_MAX = 500;

// ------------------------------------------
// キャッシュ本体
// ------------------------------------------

export class MessageCache {
  private readonly entries = new Map<string, CachedMessage>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly maxContentLength: number;
  private readonly now: () => number;

  constructor(options: MessageCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? MESSAGE_CACHE_DEFAULTS.maxEntries;
    this.ttlMs = options.ttlMs ?? MESSAGE_CACHE_DEFAULTS.ttlMs;
    this.maxContentLength = options.maxContentLength ?? MESSAGE_CACHE_DEFAULTS.maxContentLength;
    this.now = options.now ?? (() => Date.now());
  }

  private static key(guildId: string, channelId: string, messageId: string): string {
    return `${guildId}:${channelId}:${messageId}`;
  }

  // 現在保持している件数（期限切れの掃除は読み書き時に行う）。
  get size(): number {
    return this.entries.size;
  }

  // メッセージを記録する。同キーは上書きし、最新として扱う。
  put(message: Omit<CachedMessage, "content" | "cachedAt"> & { content: string }): void {
    this.pruneExpired();
    const key = MessageCache.key(message.guildId, message.channelId, message.messageId);
    this.entries.delete(key);
    this.entries.set(key, {
      guildId: message.guildId,
      channelId: message.channelId,
      messageId: message.messageId,
      authorId: message.authorId,
      authorName: message.authorName,
      content: truncateToCodePoints(message.content, this.maxContentLength),
      attachmentCount: message.attachmentCount,
      cachedAt: this.now(),
    });
    // 容量を超えたら古い順（挿入順の先頭）から捨てる。
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  // 1件引く。期限切れは無いものとして扱い、ついでに捨てる。
  get(guildId: string, channelId: string, messageId: string): CachedMessage | null {
    const key = MessageCache.key(guildId, channelId, messageId);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() - entry.cachedAt >= this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  // 編集後の本文でキャッシュを更新する。元が無ければ何もしない。
  updateContent(guildId: string, channelId: string, messageId: string, content: string): void {
    const entry = this.get(guildId, channelId, messageId);
    if (!entry) return;
    this.entries.set(MessageCache.key(guildId, channelId, messageId), {
      ...entry,
      content: truncateToCodePoints(content, this.maxContentLength),
      cachedAt: this.now(),
    });
  }

  // 1件捨てる（削除イベントの処理後に呼ぶ）。
  remove(guildId: string, channelId: string, messageId: string): void {
    this.entries.delete(MessageCache.key(guildId, channelId, messageId));
  }

  // ID 一覧に対応するキャッシュを、渡された ID の順で返す。
  listByIds(guildId: string, channelId: string, messageIds: string[]): CachedMessage[] {
    const found: CachedMessage[] = [];
    for (const messageId of messageIds) {
      const entry = this.get(guildId, channelId, messageId);
      if (entry) found.push(entry);
    }
    return found;
  }

  // ギルド分のキャッシュを全て捨てる（GuildDelete 時）。
  clearGuild(guildId: string): void {
    const prefix = `${guildId}:`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  // 期限切れをまとめて捨てる。
  pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (now - entry.cachedAt >= this.ttlMs) this.entries.delete(key);
    }
  }
}

// ------------------------------------------
// ログ本文の整形
// ------------------------------------------

// 本文の抜粋を作る。空本文はその旨を示す。
export function excerptContent(content: string): string {
  if (content.trim() === "") return "（本文なし）";
  const excerpt = truncateToCodePoints(content, LOG_EXCERPT_MAX);
  return excerpt.length < content.length ? `${excerpt}…` : excerpt;
}

// 削除ログの本文。キャッシュがあれば投稿者と本文を付け、
// 無ければ従来どおりの発生記録に「キャッシュにない」旨を添える。
export function buildMessageDeleteLog(
  entry: CachedMessage | null,
  target: { channelId: string; messageId: string },
): string {
  const head = `メッセージ削除: <#${target.channelId}> / \`${target.messageId}\``;
  if (!entry) return `${head}\n本文: （キャッシュにありません）`;
  const lines = [head, `投稿者: <@${entry.authorId}> (${entry.authorName})`];
  lines.push(`本文: ${excerptContent(entry.content)}`);
  if (entry.attachmentCount > 0) lines.push(`添付: ${entry.attachmentCount}件`);
  return lines.join("\n");
}

// 編集ログの本文。変更前はキャッシュ、変更後はイベントから
// 得られた本文（得られなければその旨）を使う。
export function buildMessageEditLog(
  before: CachedMessage | null,
  afterContent: string | null,
  target: { channelId: string; messageId: string },
): string {
  const head = `メッセージ編集: <#${target.channelId}> / \`${target.messageId}\``;
  const beforeText = before ? excerptContent(before.content) : "（キャッシュにありません）";
  const afterText =
    afterContent === null ? "（取得できませんでした）" : excerptContent(afterContent);
  const lines = [head];
  if (before) lines.push(`投稿者: <@${before.authorId}> (${before.authorName})`);
  lines.push(`変更前: ${beforeText}`);
  lines.push(`変更後: ${afterText}`);
  return lines.join("\n");
}

// 一括削除ログの本文。件数に加え、キャッシュにある分だけ
// 先頭から最大 maxSamples 件を1行要約として添える。
export function buildBulkDeleteLog(
  entries: CachedMessage[],
  target: { channelId: string; total: number },
  maxSamples = 5,
): string {
  const head = `${target.total}件のメッセージを一括削除: <#${target.channelId}>`;
  if (entries.length === 0) return head;
  const lines = [head];
  for (const entry of entries.slice(0, maxSamples)) {
    lines.push(
      `- <@${entry.authorId}>: ${truncateToCodePoints(excerptContent(entry.content), 100)}`,
    );
  }
  if (entries.length > maxSamples)
    lines.push(`ほか ${entries.length - maxSamples} 件（キャッシュ分）`);
  return lines.join("\n");
}
