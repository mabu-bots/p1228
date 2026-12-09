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
// 本文テキストが空で Embed だけの投稿（Webhook や Bot の
// お知らせ等）は、Embed の中身も平文化して一緒に保持する。
// これが無いと削除ログで「（本文なし）」となり、内容が
// 永久に失われる（2026-12-09 の利用者指摘で追加）。同じ理由で、
// ファイルだけの投稿に備えて添付の明細（ファイル名・種類・
// 大きさ・URL）も保持する。ファイル自体は保持しない。

import { truncateToCodePoints } from "./shared.js";
import { LOG_COLORS, type LogEmbedSpec } from "./log.js";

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
  // Embed の中身を平文化したもの（flattenEmbeds で生成し、
  // 保存時点で切り詰め済み）。Embed が無い投稿では空文字。
  embedsText: string;
  // 添付ファイルの明細を平文化したもの（flattenAttachments で
  // 生成し、保存時点で切り詰め済み）。ファイル自体は保持しない。
  attachmentsText: string;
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
  put(
    message: Omit<CachedMessage, "content" | "embedsText" | "attachmentsText" | "cachedAt"> & {
      content: string;
      embedsText?: string;
      attachmentsText?: string;
    },
  ): void {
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
      embedsText: truncateToCodePoints(message.embedsText ?? "", this.maxContentLength),
      attachmentsText: truncateToCodePoints(
        message.attachmentsText ?? "",
        this.maxContentLength,
      ),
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
  // embedsText を渡した場合は Embed 側も一緒に差し替える。
  updateContent(
    guildId: string,
    channelId: string,
    messageId: string,
    content: string,
    embedsText?: string,
  ): void {
    const entry = this.get(guildId, channelId, messageId);
    if (!entry) return;
    this.entries.set(MessageCache.key(guildId, channelId, messageId), {
      ...entry,
      content: truncateToCodePoints(content, this.maxContentLength),
      ...(embedsText !== undefined
        ? { embedsText: truncateToCodePoints(embedsText, this.maxContentLength) }
        : {}),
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

// Embed の構造化データ（discord.js の Embed と同形の部分）。
// ログ保存用に必要な項目だけを構造的に受ける。
export interface EmbedLike {
  title?: string | null;
  description?: string | null;
  author?: { name?: string | null } | null;
  fields?: readonly { name: string; value: string }[] | null;
  footer?: { text?: string | null } | null;
}

// Embed 群の中身を、ログに残せる平文へ落とす。著者名・
// タイトル・本文・各フィールド・フッターの順で1行ずつ並べ、
// Embed 間はそのまま連結する（空の Embed は何も残さない）。
export function flattenEmbeds(embeds: readonly EmbedLike[]): string {
  const blocks: string[] = [];
  for (const embed of embeds) {
    const lines: string[] = [];
    if (embed.author?.name) lines.push(embed.author.name);
    if (embed.title) lines.push(embed.title);
    if (embed.description) lines.push(embed.description);
    for (const field of embed.fields ?? []) lines.push(`${field.name}: ${field.value}`);
    if (embed.footer?.text) lines.push(embed.footer.text);
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }
  return blocks.join("\n");
}

// ログに載せる本文。テキスト本文と Embed の平文をこの順で
// 連結する（どちらか空なら残りだけ）。両方空なら空文字。
export function bodyTextOf(content: string, embedsText: string): string {
  return [content, embedsText].filter((part) => part.trim() !== "").join("\n");
}

// 添付ファイルの構造化データ（discord.js の Attachment と
// 同形の部分）。ログ保存用に必要な項目だけを構造的に受ける。
export interface AttachmentLike {
  name: string;
  url?: string | null;
  contentType?: string | null;
  size?: number | null;
}

// バイト数を読みやすい大きさへ整える。
export function formatBytes(size: number): string {
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

// 添付ファイル群の明細を、ログに残せる平文へ落とす。1件ごとに
// 「ファイル名（種類, 大きさ）」と URL を並べる。URL は Discord
// 側の署名付きで失効するため、失効後はファイル名等が手がかりに
// なる。ファイル自体は保持しない（常時保存をしない方針どおり）。
export function flattenAttachments(attachments: readonly AttachmentLike[]): string {
  const blocks: string[] = [];
  for (const attachment of attachments) {
    const meta: string[] = [];
    if (attachment.contentType) meta.push(attachment.contentType);
    if (typeof attachment.size === "number") meta.push(formatBytes(attachment.size));
    const lines = [meta.length > 0 ? `${attachment.name} (${meta.join(", ")})` : attachment.name];
    if (attachment.url) lines.push(attachment.url);
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n");
}

// 本文の抜粋を作る。空本文はその旨を示す。
export function excerptContent(content: string): string {
  if (content.trim() === "") return "（本文なし）";
  const excerpt = truncateToCodePoints(content, LOG_EXCERPT_MAX);
  return excerpt.length < content.length ? `${excerpt}…` : excerpt;
}

// 削除ログの Embed。キャッシュがあれば投稿者と本文を付け、
// 無ければ「キャッシュにない」旨を本文欄に添える。本文には
// Embed の平文も含むため、Embed だけの投稿でも内容が残る。
export function buildMessageDeleteLogEmbed(
  entry: CachedMessage | null,
  target: { channelId: string; messageId: string },
): LogEmbedSpec {
  const fields: LogEmbedSpec["fields"] = [
    { name: "チャンネル", value: `<#${target.channelId}>`, inline: true },
    { name: "メッセージID", value: `\`${target.messageId}\``, inline: true },
  ];
  if (entry) {
    fields.push({ name: "投稿者", value: `<@${entry.authorId}> (${entry.authorName})` });
    fields.push({ name: "本文", value: excerptContent(bodyTextOf(entry.content, entry.embedsText)) });
    if (entry.attachmentCount > 0) {
      fields.push({
        name: "添付",
        value:
          entry.attachmentsText.trim() !== ""
            ? truncateToCodePoints(entry.attachmentsText, 1000)
            : `${entry.attachmentCount}件`,
      });
    }
  } else {
    fields.push({ name: "本文", value: "（キャッシュにありません）" });
  }
  return { title: "メッセージ削除", color: LOG_COLORS.red, fields };
}

// 編集ログを出すべき更新かどうか。editedTimestamp が無い更新は
// 利用者の編集ではなく、リンク展開（Embed の後付け）やピン留め
// 状態の変化といった Discord 側の自動更新なので記録しない。
// 本文と Embed の両方がキャッシュと同一の更新も、変更として
// 記録しない（自動更新の取りこぼし対策の二重化）。
export function shouldLogMessageEdit(
  before: CachedMessage | null,
  after: { content: string; embedsText: string } | null,
  editedTimestamp: number | null,
): boolean {
  if (editedTimestamp === null) return false;
  if (
    before &&
    after &&
    before.content === after.content &&
    before.embedsText === after.embedsText
  ) {
    return false;
  }
  return true;
}

// 編集ログの Embed。変更前はキャッシュ、変更後はイベントから
// 得られた本文＋Embed（得られなければその旨）を使う。
export function buildMessageEditLogEmbed(
  before: CachedMessage | null,
  after: { content: string; embedsText: string } | null,
  target: { channelId: string; messageId: string },
): LogEmbedSpec {
  const fields: LogEmbedSpec["fields"] = [
    { name: "チャンネル", value: `<#${target.channelId}>`, inline: true },
    { name: "メッセージID", value: `\`${target.messageId}\``, inline: true },
  ];
  if (before) {
    fields.push({ name: "投稿者", value: `<@${before.authorId}> (${before.authorName})` });
  }
  fields.push({
    name: "変更前",
    value: before
      ? excerptContent(bodyTextOf(before.content, before.embedsText) || before.attachmentsText)
      : "（キャッシュにありません）",
  });
  fields.push({
    name: "変更後",
    value:
      after === null
        ? "（取得できませんでした）"
        : excerptContent(bodyTextOf(after.content, after.embedsText)),
  });
  return { title: "メッセージ編集", color: LOG_COLORS.orange, fields };
}

// 一括削除ログの Embed。件数に加え、キャッシュにある分だけ
// 先頭から最大 maxSamples 件を1行要約として本文欄に添える。
export function buildBulkDeleteLogEmbed(
  entries: CachedMessage[],
  target: { channelId: string; total: number },
  maxSamples = 5,
): LogEmbedSpec {
  const fields: LogEmbedSpec["fields"] = [
    { name: "チャンネル", value: `<#${target.channelId}>`, inline: true },
    { name: "件数", value: `${target.total}件`, inline: true },
  ];
  if (entries.length > 0) {
    const lines: string[] = [];
    for (const entry of entries.slice(0, maxSamples)) {
      lines.push(
        `- <@${entry.authorId}>: ${truncateToCodePoints(excerptContent(bodyTextOf(entry.content, entry.embedsText) || entry.attachmentsText), 100)}`,
      );
    }
    if (entries.length > maxSamples)
      lines.push(`ほか ${entries.length - maxSamples} 件（キャッシュ分）`);
    fields.push({ name: "本文（キャッシュ分）", value: truncateToCodePoints(lines.join("\n"), 1000) });
  }
  return { title: "メッセージ一括削除", color: LOG_COLORS.red, fields };
}
