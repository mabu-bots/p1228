// ==========================================
// 星燈（表側）と裏方の Gateway イベント処理
// ==========================================
// 旧実装（star-events.ts）の移植。表側（星燈）はインタラクション
// （コマンド・ボタン）だけを購読し、メンバー参加・退出・ロール変更、
// メッセージ（報酬・編集/削除ログ・スティッキー再投稿）、音声状態
// （VC ログ・vc-auto）の自動処理は裏方 Bot が購読する（分割の判断は
// DESIGN §7）。インメモリ状態は裏方の SeitouState に持ち、
// GuildCreate で再構築する。

import {
  ChannelType,
  Events,
  type Guild,
  type GuildMember,
  type Interaction,
  type Message,
  type PartialGuildMember,
  type PartialMessage,
  type TextChannel,
  type AnyThreadChannel,
  type VoiceState,
} from "discord.js";
import { execLog, logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import { getSetting, type StarSettingsMap } from "./settings.js";
import { errorMessage, formatMemberMessage } from "./shared.js";
import { resolveAutoRoleId } from "./autorole.js";
import { resolveVoiceLogChannel, type VoiceLogKind } from "./voice-log.js";
import { buildThreadCreateLogEmbed, resolveThreadLogChannel } from "./thread-log.js";
import { gameConfigOf } from "./game.js";
import { moveSticky } from "./sticky.js";
import { LOG_COLORS, sendEmbedToChannel, sendLogEmbed } from "./log.js";
import { addGuildRole, sendChannelMessage } from "./discord-ops.js";
import { cleanupStaleTemps, handleVcAutoVoice } from "./vc-auto.js";
import {
  buildBulkDeleteLogEmbed,
  buildMessageDeleteLogEmbed,
  buildMessageEditLogEmbed,
  flattenAttachments,
  flattenEmbeds,
  shouldLogMessageEdit,
} from "./message-cache.js";
import { dispatchBackstageCommand, dispatchCommand } from "./dispatcher.js";
import { notifyOps, snapshotFromGuild } from "./ops-notify.js";
import { stageForScore } from "./abuse.js";
import { syncGuildTrustCommands } from "./owner.js";
import { handleRolePanelButton } from "./admin.js";
import { handleTicketButton } from "./tickets.js";
import { handleInviteButton, handleInvitePanelButton } from "./invite-handler.js";
import { InviteTracker } from "./invite-tracker.js";
import { handleGameButton } from "./games-handler.js";
import { SeitouState } from "./state.js";

// ------------------------------------------
// 共通
// ------------------------------------------

// ハンドラの例外を記録して握りつぶす（1イベントの失敗で Bot を
// 止めない。旧実装でも Worker はイベント単位で継続していた）。
function guard(eventName: string, run: () => Promise<void>): void {
  void run().catch((error: unknown) => {
    logger.error("event_handler_failed", { event: eventName, error: errorMessage(error) });
  });
}

// 表示名の解決（旧: global_name → nick → username → id）。
function displayNameOf(member: GuildMember | PartialGuildMember): string {
  const user = member.user;
  return user.globalName || member.nickname || user.username || user.id;
}

// ------------------------------------------
// インタラクション
// ------------------------------------------

async function handleInteraction(
  deps: SeitouDeps,
  interaction: Interaction,
  dispatch: typeof dispatchCommand = dispatchCommand,
): Promise<void> {
  // オートコンプリートは旧実装どおり空の候補で応答する。
  if (interaction.isAutocomplete()) {
    await interaction.respond([]);
    return;
  }
  if (interaction.isButton()) {
    // 裏方はボタンを扱わない（パネルのボタンは星燈の担当）。
    if (dispatch === dispatchBackstageCommand) return;
    if (await handleGameButton(deps, interaction)) return;
    if (await handleTicketButton(deps, interaction)) return;
    if (await handleInvitePanelButton(deps, interaction)) return;
    if (await handleInviteButton(deps, interaction)) return;
    if (interaction.customId.startsWith("star-role:")) {
      await handleRolePanelButton(deps, interaction);
      return;
    }
    await interaction.reply({ content: "無効なロールパネルです。", flags: 64 });
    return;
  }
  if (!interaction.isChatInputCommand()) return;

  const command = interaction.commandName;
  const userId = interaction.user.id;
  try {
    await dispatch(deps, interaction);
    execLog(command, interaction.guildId ?? undefined, interaction.channelId, userId);
  } catch (error) {
    execLog(command, interaction.guildId ?? undefined, interaction.channelId, userId, error);
    logger.error("command_failed", { command, error: errorMessage(error) });
    // 旧実装はエラー時に応答しなかったが、再実装では「応答なしで
    // ハングする」状態を避けるため、汎用の失敗文を返す（意図的な差異）。
    try {
      if (interaction.deferred) {
        await interaction.editReply({ content: "処理中にエラーが発生しました。" });
      } else if (!interaction.replied) {
        await interaction.reply({ content: "処理中にエラーが発生しました。", flags: 64 });
      }
    } catch {
      // チャンネル削除等で応答自体が届かない場合は記録のみ。
    }
  }
}

// ------------------------------------------
// ギルドのスナップショット
// ------------------------------------------

async function handleGuildCreate(deps: SeitouDeps, guild: Guild): Promise<void> {
  const { state } = deps;
  state.guildNames.set(guild.id, guild.name);
  for (const channel of guild.channels.cache.values()) {
    if (
      (channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice) &&
      channel.parentId
    ) {
      state.channelParents.set(SeitouState.key(guild.id, channel.id), channel.parentId);
    }
  }
  // メンバー全件を取り直してロール・名前のスナップショットを作る。
  // 取得できない場合はキャッシュ分だけで続行する。
  let members: Iterable<GuildMember> = guild.members.cache.values();
  try {
    members = (await guild.members.fetch()).values();
  } catch (error) {
    logger.warn("guild_members_fetch_failed", { guild_id: guild.id, error: errorMessage(error) });
  }
  for (const member of members) {
    state.memberRoles.set(
      SeitouState.key(guild.id, member.user.id),
      new Set(member.roles.cache.keys()),
    );
    state.setMemberName(guild.id, member.user.id, displayNameOf(member));
  }
  for (const voiceState of guild.voiceStates.cache.values()) {
    if (voiceState.channelId) {
      state.voiceChannels.set(SeitouState.key(guild.id, voiceState.id), voiceState.channelId);
    }
  }
  // 再起動後に残った空の一時VCを掃除する。
  await cleanupStaleTemps(deps, guild.id);
}

// ------------------------------------------
// メンバーイベント
// ------------------------------------------

async function handleMemberAdd(deps: SeitouDeps, member: GuildMember): Promise<void> {
  const guildId = member.guild.id;
  const user = member.user;
  if (!user?.id) return;
  const isBot = !!user.bot;
  const settings = deps.settings.getAll(guildId);
  const username = displayNameOf(member);
  deps.state.setMemberName(guildId, user.id, username);

  // ブラックリストは通常ユーザーのみが対象。Bot は対象外とする。
  if (!isBot && deps.store.isGuildBlacklisted(guildId, user.id)) {
    logger.warn("automatic_role_denied_by_blacklist", { guild_id: guildId, user_id: user.id });
    await sendLogEmbed(deps, settings, "autorole_refused", {
      title: "自動ロール付与を拒否",
      color: LOG_COLORS.red,
      description: `ブラックリスト対象のため、自動ロール付与を拒否しました: ${username} (\`${user.id}\`)`,
    });
  } else {
    // ユーザー用／Bot用で付与先ロールを分ける。旧形式 { role_id } はユーザー用。
    const roleId = resolveAutoRoleId(settings, isBot);
    if (roleId) {
      try {
        await addGuildRole(deps.client, guildId, user.id, roleId);
      } catch (error) {
        logger.error("automatic_role_grant_failed", {
          guild_id: guildId,
          user_id: user.id,
          role_id: roleId,
          is_bot: isBot,
          error: errorMessage(error),
        });
        await sendLogEmbed(deps, settings, "autorole_refused", {
          title: "自動ロール付与に失敗",
          color: LOG_COLORS.red,
          description: `自動ロールを付与できませんでした: ${username} (\`${user.id}\`)`,
        });
      }
    }
  }
  // 参加メッセージは通常ユーザー向けのみ（Bot 参加では送らない）。
  if (!isBot) {
    const welcome = getSetting<{ channel_id?: string; message?: string } | null>(
      settings,
      "member_join",
      null,
    );
    if (welcome?.channel_id && welcome.message) {
      await sendChannelMessage(
        deps.client,
        welcome.channel_id,
        formatMemberMessage(
          welcome.message,
          user.id,
          username,
          deps.state.guildNames.get(guildId) ?? guildId,
        ),
        { suppressMentions: true },
      );
    }
  }
  deps.state.memberRoles.set(SeitouState.key(guildId, user.id), new Set(member.roles.cache.keys()));
  await sendLogEmbed(deps, settings, "member_join", {
    title: "メンバー参加",
    color: LOG_COLORS.green,
    fields: [
      { name: "ユーザー", value: `<@${user.id}> (${username})` },
      { name: "ユーザーID", value: `\`${user.id}\``, inline: true },
      ...(isBot ? [{ name: "区分", value: "Bot", inline: true }] : []),
    ],
  });
}

async function handleMemberRemove(
  deps: SeitouDeps,
  member: GuildMember | PartialGuildMember,
): Promise<void> {
  const guildId = member.guild.id;
  const user = member.user;
  if (!user?.id) return;
  const isBot = !!user.bot;
  const settings = deps.settings.getAll(guildId);
  const username = displayNameOf(member);
  // 退出メッセージは通常ユーザー向けのみ（Bot 退出では送らない）。
  const goodbye = !isBot
    ? getSetting<{ channel_id?: string; message?: string } | null>(settings, "member_leave", null)
    : null;
  if (goodbye?.channel_id && goodbye.message) {
    await sendChannelMessage(
      deps.client,
      goodbye.channel_id,
      formatMemberMessage(
        goodbye.message,
        user.id,
        username,
        deps.state.guildNames.get(guildId) ?? guildId,
      ),
      { suppressMentions: true },
    );
  }
  deps.state.memberRoles.delete(SeitouState.key(guildId, user.id));
  await sendLogEmbed(deps, settings, "member_leave", {
    title: "メンバー退出",
    color: LOG_COLORS.orange,
    fields: [
      { name: "ユーザー", value: `<@${user.id}> (${username})` },
      { name: "ユーザーID", value: `\`${user.id}\``, inline: true },
      ...(isBot ? [{ name: "区分", value: "Bot", inline: true }] : []),
    ],
  });
}

async function handleMemberUpdate(deps: SeitouDeps, newMember: GuildMember): Promise<void> {
  const guildId = newMember.guild.id;
  const user = newMember.user;
  if (!user?.id) return;
  const username = displayNameOf(newMember);
  deps.state.setMemberName(guildId, user.id, username);
  const key = SeitouState.key(guildId, user.id);
  const nextRoles = new Set(newMember.roles.cache.keys());
  const previousRoles = deps.state.memberRoles.get(key);
  deps.state.memberRoles.set(key, nextRoles);
  // 以前のロールが記録されている場合にだけ変更を記録する。
  if (previousRoles) {
    const added = [...nextRoles].filter((role) => !previousRoles.has(role));
    const removed = [...previousRoles].filter((role) => !nextRoles.has(role));
    if (added.length || removed.length) {
      const settings = deps.settings.getAll(guildId);
      await sendLogEmbed(deps, settings, "role_update", {
        title: "ロール変更",
        color: LOG_COLORS.blue,
        fields: [
          { name: "ユーザー", value: `<@${user.id}> (${username})` },
          {
            name: "追加",
            value: added.map((role) => `<@&${role}>`).join(", ") || "なし",
          },
          {
            name: "削除",
            value: removed.map((role) => `<@&${role}>`).join(", ") || "なし",
          },
        ],
      });
    }
  }
}

// ------------------------------------------
// 音声状態イベント
// ------------------------------------------

async function handleVoiceStateUpdate(
  deps: SeitouDeps,
  oldState: VoiceState,
  newState: VoiceState,
): Promise<void> {
  const guildId = newState.guild.id;
  const userId = newState.id;
  if (!guildId || !userId) return;
  const key = SeitouState.key(guildId, userId);
  const oldChannel = deps.state.voiceChannels.get(key) ?? "";
  const newChannel = newState.channelId ?? "";
  if (newChannel) deps.state.voiceChannels.set(key, newChannel);
  else deps.state.voiceChannels.delete(key);
  if (oldChannel === newChannel) return;

  const settings = deps.settings.getAll(guildId);
  const kind: VoiceLogKind = !oldChannel ? "join" : !newChannel ? "leave" : "move";
  // 移動は「新しいチャンネルへの入室」として解決する。
  const targetChannel = newChannel || oldChannel;
  const categoryId = deps.state.channelParents.get(SeitouState.key(guildId, targetChannel)) ?? "";
  const logChannel = resolveVoiceLogChannel(
    settings,
    targetChannel,
    categoryId,
    kind === "move" ? "join" : kind,
  );
  if (logChannel) {
    const userField = { name: "ユーザー", value: `<@${userId}>` };
    if (kind === "join") {
      await sendEmbedToChannel(deps, logChannel, {
        title: "VC参加",
        color: LOG_COLORS.green,
        fields: [userField, { name: "チャンネル", value: `<#${newChannel}>` }],
      });
    } else if (kind === "leave") {
      await sendEmbedToChannel(deps, logChannel, {
        title: "VC退出",
        color: LOG_COLORS.orange,
        fields: [userField, { name: "チャンネル", value: `<#${oldChannel}>` }],
      });
    } else {
      await sendEmbedToChannel(deps, logChannel, {
        title: "VC移動",
        color: LOG_COLORS.blue,
        fields: [userField, { name: "移動", value: `<#${oldChannel}> → <#${newChannel}>` }],
      });
    }
  }

  await handleVcAutoVoice(deps, guildId, userId, oldChannel, newChannel, settings);
}

// ------------------------------------------
// スレッドイベント
// ------------------------------------------

// スレッド作成ログを送る。新規作成時のみ対象とし、送信先は
// カテゴリー別 → 全体の優先順で1件だけに送る（thread-log.ts）。
// フォーラム投稿として作られたスレッドも ThreadCreate で届くため
// 同じ経路で扱える。
async function handleThreadCreate(
  deps: SeitouDeps,
  thread: AnyThreadChannel,
  newlyCreated: boolean,
): Promise<void> {
  if (!newlyCreated) return;
  const guildId = thread.guildId;
  if (!guildId) return;
  const parentId = thread.parentId ?? "";

  // カテゴリーの解決: 親チャンネルの parentId から引く。
  // channelParents は VC 専用の追跡のためテキスト/フォーラムの親は
  // 通常入っていないので、Discord 側の親チャンネル情報を正とする
  // （キャッシュに無ければ取得を試みる）。
  let parentChannel: {
    parentId?: string | null;
    parent?: { id: string; name: string } | null;
  } | null = thread.parent ?? null;
  if ((!parentChannel || !parentChannel.parentId) && parentId) {
    try {
      const fetched = await deps.client.channels.fetch(parentId);
      if (fetched && "parentId" in fetched) {
        parentChannel = fetched as typeof parentChannel;
      }
    } catch {
      // 親チャンネルが引けない場合はカテゴリー不明として全体用へ送る。
    }
  }
  const categoryId =
    parentChannel?.parentId ??
    (parentId ? (deps.state.channelParents.get(SeitouState.key(guildId, parentId)) ?? "") : "");
  const categoryName = parentChannel?.parent?.name ?? "";

  const settings = deps.settings.getAll(guildId);
  const logChannel = resolveThreadLogChannel(settings, categoryId);
  if (!logChannel) return;
  await sendEmbedToChannel(
    deps,
    logChannel,
    buildThreadCreateLogEmbed({
      threadId: thread.id,
      threadName: thread.name,
      parentChannelId: parentId,
      ownerId: thread.ownerId ?? "",
      categoryId,
      categoryName,
    }),
  );
}

// ------------------------------------------
// メッセージイベント
// ------------------------------------------

// そのチャンネルのスティッキーを最下部へ再投稿する。
async function repostSticky(deps: SeitouDeps, guildId: string, channelId: string): Promise<void> {
  const sticky = deps.store.getStickyMessage(guildId, channelId);
  if (!sticky) return;
  const sent = await moveSticky(deps, sticky);
  deps.store.updateStickyMessageId(guildId, channelId, "", sent.id);
}

// 削除・編集ログに本文を付けるため、メッセージをキャッシュへ
// 記録する（Bot の投稿も含む。有界・永続化なし）。
function putMessageToCache(deps: SeitouDeps, guildId: string, message: Message): void {
  if (!message.author?.id) return;
  deps.state.messageCache.put({
    guildId,
    channelId: message.channelId,
    messageId: message.id,
    authorId: message.author.id,
    authorName: message.author.globalName || message.author.username || message.author.id,
    content: message.content ?? "",
    embedsText: flattenEmbeds(message.embeds ?? []),
    attachmentsText: flattenAttachments([...(message.attachments?.values() ?? [])]),
    attachmentCount: message.attachments?.size ?? 0,
  });
}

// 起動時のキャッシュ補完。キャッシュはインメモリのため、
// 再起動すると再起動前の投稿が「キャッシュにありません」に
// なる。これを埋めるため、ClientReady と GuildCreate で
// テキスト系チャンネルの直近分を取り直す。保持方針
// （有界・永続化なし）は変えず、取得はチャンネルごとに失敗を
// 許容する。
const BACKFILL_CHANNEL_TYPES: ReadonlySet<ChannelType> = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);
const BACKFILL_PER_CHANNEL = 50;

async function backfillMessageCache(deps: SeitouDeps, guild: Guild): Promise<void> {
  const fetched: Message[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (!BACKFILL_CHANNEL_TYPES.has(channel.type)) continue;
    try {
      const messages = await (channel as unknown as TextChannel).messages.fetch({
        limit: BACKFILL_PER_CHANNEL,
      });
      fetched.push(...messages.values());
    } catch (error) {
      logger.warn("message_cache_backfill_channel_failed", {
        guild_id: guild.id,
        channel_id: channel.id,
        error: errorMessage(error),
      });
    }
  }
  // 古い順に入れて、容量超過時は新しい投稿が残るようにする。
  fetched.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  for (const message of fetched) putMessageToCache(deps, guild.id, message);
  logger.info("message_cache_backfilled", { guild_id: guild.id, count: fetched.length });
}

async function handleMessageCreate(deps: SeitouDeps, message: Message): Promise<void> {
  const guildId = message.guildId;
  if (!guildId || !message.author?.id) return;
  putMessageToCache(deps, guildId, message);
  if (message.author.bot) return;
  const settings = deps.settings.getAll(guildId);
  // メッセージ報酬（冪等性は台帳の event_key が担保する）。
  const game = gameConfigOf(settings);
  deps.store.earnPoints({
    guildId,
    userId: message.author.id,
    eventId: message.id,
    points: game.points_per_message,
    cooldownSeconds: game.cooldown_seconds,
    dailyLimit: game.daily_limit,
  });
  // スティッキー: 人間の投稿の後に再投稿する。スティッキー自身
  // （Bot の投稿）は author.bot で既に除外されている。
  const sticky = deps.store.getStickyMessage(guildId, message.channelId);
  if (sticky && sticky.messageId !== message.id) {
    const sent = await moveSticky(deps, sticky);
    deps.store.updateStickyMessageId(guildId, message.channelId, "", sent.id);
  }
}

async function handleMessageUpdate(
  deps: SeitouDeps,
  newMessage: Message | PartialMessage,
): Promise<void> {
  const guildId = newMessage.guildId;
  if (!guildId) return;
  const settings = deps.settings.getAll(guildId);
  const cache = deps.state.messageCache;
  const before = cache.get(guildId, newMessage.channelId, newMessage.id);
  const afterContent = typeof newMessage.content === "string" ? newMessage.content : null;
  const afterEmbedsText = Array.isArray(newMessage.embeds)
    ? flattenEmbeds(newMessage.embeds)
    : null;
  const after =
    afterContent === null && afterEmbedsText === null
      ? null
      : { content: afterContent ?? "", embedsText: afterEmbedsText ?? "" };
  // リンク展開などの自動更新や、内容が変わっていない更新は
  // 編集ログに出さない（キャッシュの追随だけ行う）。
  if (shouldLogMessageEdit(before, after, newMessage.editedTimestamp ?? null)) {
    await sendLogEmbed(
      deps,
      settings,
      "message_edit",
      buildMessageEditLogEmbed(before, after, {
        channelId: newMessage.channelId,
        messageId: newMessage.id,
      }),
    );
  }
  // 次の編集・削除に備えて、キャッシュを編集後の本文へ更新する。
  if (after !== null) {
    if (before) {
      cache.updateContent(
        guildId,
        newMessage.channelId,
        newMessage.id,
        after.content,
        after.embedsText,
      );
    } else if (newMessage.author?.id) {
      cache.put({
        guildId,
        channelId: newMessage.channelId,
        messageId: newMessage.id,
        authorId: newMessage.author.id,
        authorName:
          newMessage.author.globalName || newMessage.author.username || newMessage.author.id,
        content: after.content,
        embedsText: after.embedsText,
        attachmentsText: flattenAttachments([...(newMessage.attachments?.values() ?? [])]),
        attachmentCount: newMessage.attachments?.size ?? 0,
      });
    }
  }
}

async function handleMessageDelete(
  deps: SeitouDeps,
  message: Message | PartialMessage,
): Promise<void> {
  const guildId = message.guildId;
  if (!guildId) return;
  const settings = deps.settings.getAll(guildId);
  const cache = deps.state.messageCache;
  const entry = cache.get(guildId, message.channelId, message.id);
  await sendLogEmbed(
    deps,
    settings,
    "message_delete",
    buildMessageDeleteLogEmbed(entry, { channelId: message.channelId, messageId: message.id }),
  );
  cache.remove(guildId, message.channelId, message.id);
  const sticky = deps.store.getStickyMessage(guildId, message.channelId);
  if (sticky && sticky.messageId === message.id) {
    await repostSticky(deps, guildId, message.channelId);
  }
}

// ------------------------------------------
// 購読の登録（表側 / 裏方）
// ------------------------------------------

// 星燈がギルドへ追加されたときの処理（信頼モデル）。
// ブラックリスト登録済みなら退出し、未信頼ギルドへの新規追加は
// 判断材料として運営へレポートする。あわせて未信頼ギルド専用
// コマンド（/features とハニーポット）の登録を信頼状態へ合わせる。
// GuildCreate は起動時にも既存ギルド分が届くため、新規追加の
// 判定は「DB に記録が無い」かつ「参加時刻が直近」の両方で行う。
export async function handleGeneralGuildCreate(deps: SeitouDeps, guild: Guild): Promise<void> {
  const snapshot = snapshotFromGuild(guild);
  if (deps.store.isBlockedGuild(guild.id)) {
    await notifyOps({
      webhookUrl: deps.opsWebhookUrl ?? null,
      fetchFn: deps.fetchFn,
      notification: {
        ...snapshot,
        kind: "blocked_guild",
        totalScore: deps.store.getGuildAbuseTotal(guild.id),
        stage: stageForScore(deps.store.getGuildAbuseTotal(guild.id)),
        detail: "ブラックリスト登録済みのため退出します。",
      },
    });
    try {
      await guild.leave();
    } catch (error) {
      logger.warn("blocked_guild_leave_failed", {
        guild_id: guild.id,
        error: errorMessage(error),
      });
    }
    return;
  }

  const existed = deps.store.getGuild(guild.id) !== null;
  deps.store.upsertGuild({ guildId: guild.id, name: guild.name });
  await syncGuildTrustCommands(deps, guild.id);

  const joinedRecently =
    guild.joinedTimestamp !== null && Date.now() - guild.joinedTimestamp < 10 * 60_000;
  if (!existed && joinedRecently && !deps.store.isTrustedGuild(guild.id)) {
    const total = deps.store.getGuildAbuseTotal(guild.id);
    logger.info("untrusted_guild_joined", { guild_id: guild.id, guild_name: guild.name });
    await notifyOps({
      webhookUrl: deps.opsWebhookUrl ?? null,
      fetchFn: deps.fetchFn,
      notification: {
        ...snapshot,
        kind: "guild_joined",
        totalScore: total,
        stage: stageForScore(total),
      },
    });
  }
}

// 表側（星燈）の購読: インタラクション（コマンドとボタン）と、
// 信頼モデル用の GuildCreate。イベント自動処理は裏方へ分離した
// （DESIGN §7 の分割記録）。
export function registerSeitouEvents(deps: SeitouDeps): void {
  const { client } = deps;

  client.on(Events.InteractionCreate, (interaction) => {
    guard("INTERACTION_CREATE", () => handleInteraction(deps, interaction));
  });
  client.on(Events.GuildCreate, (guild) => {
    guard("GUILD_CREATE", () => handleGeneralGuildCreate(deps, guild));
  });
}

// 裏方（backstage）の購読: Guild のスナップショット構築と、
// メンバー・音声・メッセージ・チャンネルのイベント自動処理。
// 加えて、裏方機能の設定コマンド（移植分）も受ける。
export function registerBackstageEvents(deps: SeitouDeps): void {
  const { client, state } = deps;
  // 招待リンクの追跡エンジン（参加検知と追跡は、特権 intent
  // GuildMembers を持つ影縫の担当）。
  const inviteTracker = new InviteTracker(deps);

  // 裏方へ移植した設定コマンドを受ける（2026-12-05 の移植）。
  client.on(Events.InteractionCreate, (interaction) => {
    guard("INTERACTION_CREATE", () =>
      handleInteraction(deps, interaction, dispatchBackstageCommand),
    );
  });

  client.on(Events.GuildCreate, (guild) => {
    guard("GUILD_CREATE", () => handleGuildCreate(deps, guild));
  });
  // 招待スナップショットの初期化は既存の GuildCreate 処理と分けて
  // 包み、トラッカー側の失敗が既存処理へ影響しないようにする。
  client.on(Events.GuildCreate, (guild) => {
    guard("INVITE_SYNC", () => inviteTracker.syncGuild(guild));
  });
  // メッセージキャッシュの起動時補完も同様に分けて包む。
  client.on(Events.GuildCreate, (guild) => {
    guard("MESSAGE_CACHE_BACKFILL", () => backfillMessageCache(deps, guild));
  });
  // 起動時の補完は ClientReady からも行う。GuildCreate は
  // 起動時に発火しない場合があるため（2026-12-09 に実測）、
  // READY 後に参加中ギルドを走査して補完する。GuildCreate 側と
  // 重なっても、キャッシュへの再記録は冪等で害はない。
  client.on(Events.ClientReady, (readyClient) => {
    for (const guild of readyClient.guilds.cache.values()) {
      guard("MESSAGE_CACHE_BACKFILL", () => backfillMessageCache(deps, guild));
    }
  });
  client.on(Events.GuildDelete, (guild) => {
    state.clearGuild(guild.id);
  });
  const trackChannel = (
    guildId: string,
    channelId: string,
    type: ChannelType,
    parentId: string | null,
  ) => {
    const key = SeitouState.key(guildId, channelId);
    if ((type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice) && parentId) {
      state.channelParents.set(key, parentId);
    } else {
      state.channelParents.delete(key);
    }
  };
  client.on(Events.ChannelCreate, (channel) => {
    if ("guild" in channel && channel.guild)
      trackChannel(channel.guild.id, channel.id, channel.type, channel.parentId);
  });
  client.on(Events.ChannelUpdate, (_oldChannel, newChannel) => {
    if ("guild" in newChannel && newChannel.guild) {
      trackChannel(newChannel.guild.id, newChannel.id, newChannel.type, newChannel.parentId);
    }
  });
  client.on(Events.ChannelDelete, (channel) => {
    if ("guild" in channel && channel.guild) {
      state.channelParents.delete(SeitouState.key(channel.guild.id, channel.id));
    }
  });
  client.on(Events.GuildMemberAdd, (member) => {
    guard("GUILD_MEMBER_ADD", () => handleMemberAdd(deps, member));
  });
  client.on(Events.GuildMemberAdd, (member) => {
    guard("INVITE_MEMBER_ADD", () => inviteTracker.handleMemberAdd(member));
  });
  client.on(Events.GuildMemberRemove, (member) => {
    guard("GUILD_MEMBER_REMOVE", () => handleMemberRemove(deps, member));
  });
  client.on(Events.GuildMemberRemove, (member) => {
    guard("INVITE_MEMBER_REMOVE", () => inviteTracker.handleMemberRemove(member));
  });
  client.on(Events.InviteCreate, (invite) => {
    guard("INVITE_CREATE", () => inviteTracker.handleInviteCreate(invite));
  });
  client.on(Events.InviteDelete, (invite) => {
    guard("INVITE_DELETE", async () => {
      inviteTracker.handleInviteDelete(invite);
    });
  });
  client.on(Events.GuildMemberUpdate, (_oldMember, newMember) => {
    guard("GUILD_MEMBER_UPDATE", () => handleMemberUpdate(deps, newMember));
  });
  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    guard("VOICE_STATE_UPDATE", () => handleVoiceStateUpdate(deps, oldState, newState));
  });
  client.on(Events.ThreadCreate, (thread, newlyCreated) => {
    guard("THREAD_CREATE", () => handleThreadCreate(deps, thread, newlyCreated));
  });
  client.on(Events.MessageCreate, (message) => {
    guard("MESSAGE_CREATE", () => handleMessageCreate(deps, message));
  });
  client.on(Events.MessageUpdate, (_oldMessage, newMessage) => {
    guard("MESSAGE_UPDATE", () => handleMessageUpdate(deps, newMessage));
  });
  client.on(Events.MessageDelete, (message) => {
    guard("MESSAGE_DELETE", () => handleMessageDelete(deps, message));
  });
  client.on(Events.MessageBulkDelete, (messages, channel) => {
    guard("MESSAGE_DELETE_BULK", async () => {
      const guildId = channel.guildId;
      if (!guildId) return;
      const settings: StarSettingsMap = deps.settings.getAll(guildId);
      const ids = [...messages.keys()];
      const cache = deps.state.messageCache;
      const cached = cache.listByIds(guildId, channel.id, ids);
      await sendLogEmbed(
        deps,
        settings,
        "message_delete",
        buildBulkDeleteLogEmbed(cached, { channelId: channel.id, total: ids.length }),
      );
      for (const id of ids) cache.remove(guildId, channel.id, id);
      const sticky = deps.store.getStickyMessage(guildId, channel.id);
      if (sticky && ids.includes(sticky.messageId)) {
        await repostSticky(deps, guildId, channel.id);
      }
    });
  });
}
