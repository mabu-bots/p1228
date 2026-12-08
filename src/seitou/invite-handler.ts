// ==========================================
// 招待リンクのコマンド・パネル処理（星燈側）
// ==========================================
// /invite コマンド（create / stats / ranking / recent / panel）の
// 処理と、個人パネル・設置パネルのボタン処理。/invite create は
// ボタン式のパネルを開き、リンクの作成と作り直しはパネル上の
// ボタンで行う。リンク生成は Bot が招待を作り、対応表に「誰の
// リンクか」を記録することで、参加時に招待者を特定できるように
// する。移植元 invite-tracker-bot の commands.ts から移した。
// 通知先の設定は移植元の /invite log / logoff ではなく、影縫の
// /logs 種別（invite_create 等）へ統合した（DESIGN §7）。

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Channel,
  type ChatInputCommandInteraction,
  type Guild,
  type NewsChannel,
  type StageChannel,
  type TextChannel,
  type VoiceChannel,
} from "discord.js";
import { logger } from "../logger.js";
import type { InviteLinkRecord } from "../db/invites.js";
import type { SeitouDeps } from "./deps.js";
import { errorMessage } from "./shared.js";
import { computeRanking, computeStats } from "./invite.js";
import {
  inviteCreatedEmbed,
  inviteUrl,
  rankingEmbed,
  recentEmbed,
  statsEmbed,
} from "./invite-embeds.js";
import { sendInviteLogEmbed } from "./invite-tracker.js";
import { replyEphemeral } from "./reply.js";

// ------------------------------------------
// 共通の判定
// ------------------------------------------

// 招待リンクを作れるチャンネルかどうか（ギルド内のテキスト系・ボイス系）。
type InviteCapableChannel = TextChannel | NewsChannel | VoiceChannel | StageChannel;

function canCreateInvite(channel: Channel | null): channel is InviteCapableChannel {
  return (
    channel !== null &&
    "createInvite" in channel &&
    typeof (channel as { createInvite?: unknown }).createInvite === "function"
  );
}

// サーバー管理権限（ManageGuild）を持っているか。
function canManageGuild(interaction: ChatInputCommandInteraction | ButtonInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
}

// ------------------------------------------
// 個人パネルのボタン customId
// ------------------------------------------
// 形式は invite:<操作>:<所有者ID>:<招待先チャンネルID>。

export type InviteButtonAction = "create" | "regen" | "regen-confirm" | "cancel";

// ボタンの customId を組み立てる。
export function inviteButtonId(
  action: InviteButtonAction,
  ownerId: string,
  channelId: string,
): string {
  return `invite:${action}:${ownerId}:${channelId}`;
}

// customId を解釈する。形式が違うものは null。
export function parseInviteButtonId(
  customId: string,
): { action: InviteButtonAction; ownerId: string; channelId: string } | null {
  const parts = customId.split(":");
  if (parts.length !== 4 || parts[0] !== "invite") return null;
  const [, action, ownerId, channelId] = parts;
  if (
    action !== "create" &&
    action !== "regen" &&
    action !== "regen-confirm" &&
    action !== "cancel"
  ) {
    return null;
  }
  if (!ownerId || !channelId) return null;
  return { action, ownerId, channelId };
}

// パネルの表示を作る。リンクの有無と、作り直しの確認中かどうかで出し分ける。
export function buildPanel(args: {
  link: InviteLinkRecord | null;
  ownerId: string;
  channelId: string;
  confirmingRegen?: boolean;
}): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
  const { link, ownerId, channelId } = args;
  if (args.confirmingRegen && link) {
    return {
      content:
        "⚠️ リンクを作り直すと、今のリンクは使えなくなります。\n" +
        `現在のリンク: ${inviteUrl(link.code)}\nよろしいですか？`,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(inviteButtonId("regen-confirm", ownerId, channelId))
            .setLabel("作り直す")
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId(inviteButtonId("cancel", ownerId, channelId))
            .setLabel("キャンセル")
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
    };
  }
  if (link) {
    return {
      content:
        "🔗 あなたの専用招待リンクはこちらです（無期限・回数無制限）:\n" +
        `${inviteUrl(link.code)}\n招待先: <#${link.channelId}>`,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(inviteButtonId("regen", ownerId, channelId))
            .setLabel("リンクを作り直す")
            .setStyle(ButtonStyle.Secondary),
        ),
      ],
    };
  }
  return {
    content:
      "🔗 あなた専用の招待リンクはまだありません。\n" +
      `下のボタンで作成できます（招待先: <#${channelId}>）。\n` +
      "リンクは無期限・回数無制限で、このリンクから参加した人はあなたの招待として記録されます。",
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(inviteButtonId("create", ownerId, channelId))
          .setLabel("招待リンクを作成する")
          .setStyle(ButtonStyle.Primary),
      ),
    ],
  };
}

// ------------------------------------------
// 設置パネルのボタン customId
// ------------------------------------------
// 設置パネルは全員が押せるため、所有者は埋め込まない。

export type PlacedPanelAction = "create" | "open";

// 設置パネルのボタン customId を組み立てる。
export function placedPanelButtonId(action: PlacedPanelAction): string {
  return `invitepanel:${action}`;
}

// 設置パネルのボタン customId を解釈する。形式が違うものは null。
export function parsePlacedPanelButtonId(customId: string): { action: PlacedPanelAction } | null {
  const parts = customId.split(":");
  if (parts.length !== 2 || parts[0] !== "invitepanel") return null;
  if (parts[1] !== "create" && parts[1] !== "open") return null;
  return { action: parts[1] };
}

// 設置パネルの表示を作る。
export function buildPlacedPanel(): {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
} {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🔗 招待リンク発行パネル")
    .setDescription(
      "下のボタンから、あなた専用の招待リンクを作れます。\n" +
        "・リンクは無期限・回数無制限で、1人1件までです\n" +
        "・このリンクから誰かが参加すると、あなたの招待として記録されます\n" +
        "・作り直しは「確認・作り直し」ボタンから行えます",
    );
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(placedPanelButtonId("create"))
          .setLabel("招待リンクを作成する")
          .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
          .setCustomId(placedPanelButtonId("open"))
          .setLabel("自分のリンクを確認・作り直し")
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

// ------------------------------------------
// リンク作成
// ------------------------------------------

// 指定チャンネル宛てにユーザーの専用リンクを作り、対応表へ記録して
// 作成を通知する。作れない場合は利用者向けの文言で Error を投げる
// （権限不足を握りつぶして成功扱いにはしない）。
async function createUserLink(
  deps: SeitouDeps,
  guild: Guild,
  owner: { id: string; tag: string },
  channelId: string,
): Promise<InviteLinkRecord> {
  // チャンネルは ID からギルドのチャンネルとして取り直す。
  const target =
    guild.channels.cache.get(channelId) ??
    (await guild.channels.fetch(channelId).catch(() => null));
  if (!canCreateInvite(target)) {
    throw new Error(
      "そのチャンネルには招待リンクを作れません。テキストチャンネルを指定してください。",
    );
  }
  const me = guild.members.me;
  if (me && !target.permissionsFor(me)?.has(PermissionFlagsBits.CreateInstantInvite)) {
    throw new Error("Bot に、そのチャンネルで招待リンクを作る権限がありません。");
  }
  const invite = await target.createInvite({
    maxAge: 0,
    maxUses: 0,
    unique: true,
    reason: `invite-tracker: ${owner.tag} の専用招待リンク`,
  });
  const link: InviteLinkRecord = {
    guildId: guild.id,
    code: invite.code,
    ownerId: owner.id,
    channelId: target.id,
    createdAt: Date.now(),
  };
  deps.store.addInviteLink(link);
  await sendInviteLogEmbed(
    deps,
    guild.id,
    "invite_create",
    inviteCreatedEmbed({
      userId: owner.id,
      viaBot: true,
      code: link.code,
      channelId: link.channelId,
      at: link.createdAt,
    }),
  );
  return link;
}

// ------------------------------------------
// コマンド処理
// ------------------------------------------

// /invite なら処理して true を返す。
export async function handleInviteCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (interaction.commandName !== "invite") return false;
  const guild = interaction.guild;
  if (!guild || !interaction.guildId) {
    await replyEphemeral(interaction, "このコマンドはサーバー内でのみ使えます。");
    return true;
  }
  const guildId = interaction.guildId;
  const sub = interaction.options.getSubcommand();

  if (sub === "create") {
    // オプションのチャンネルは部分オブジェクトで返ることがあるため、ID だけを使う。
    const channelOption = interaction.options.getChannel("channel");
    const channelId = channelOption?.id ?? interaction.channelId;
    const link = deps.store.getInviteLinkByOwner(guildId, interaction.user.id);
    await interaction.reply({
      ...buildPanel({ link, ownerId: interaction.user.id, channelId }),
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (sub === "stats") {
    const target = interaction.options.getUser("user") ?? interaction.user;
    const stats = computeStats(deps.store.listInviteJoins(guildId), guildId, target.id);
    const link = deps.store.getInviteLinkByOwner(guildId, target.id);
    await interaction.reply({ embeds: [statsEmbed({ userId: target.id, stats, link })] });
    return true;
  }

  if (sub === "ranking") {
    const entries = computeRanking(deps.store.listInviteJoins(guildId), guildId, 10);
    await interaction.reply({ embeds: [rankingEmbed(entries)] });
    return true;
  }

  if (sub === "recent") {
    if (!canManageGuild(interaction)) {
      await replyEphemeral(
        interaction,
        "このコマンドはサーバー管理権限（ManageGuild）が必要です。",
      );
      return true;
    }
    await interaction.reply({
      embeds: [recentEmbed(deps.store.recentInviteJoins(guildId, 10))],
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (sub === "panel") {
    if (!canManageGuild(interaction)) {
      await replyEphemeral(
        interaction,
        "このコマンドはサーバー管理権限（ManageGuild）が必要です。",
      );
      return true;
    }
    const channelOption = interaction.options.getChannel("channel");
    const channelId = channelOption?.id ?? interaction.channelId;
    const target =
      guild.channels.cache.get(channelId) ??
      (await guild.channels.fetch(channelId).catch(() => null));
    if (
      !target ||
      (target.type !== ChannelType.GuildText && target.type !== ChannelType.GuildAnnouncement)
    ) {
      await replyEphemeral(interaction, "設置先はテキストチャンネルを指定してください。");
      return true;
    }
    const me = guild.members.me;
    if (
      me &&
      (!target.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages) ||
        !target.permissionsFor(me)?.has(PermissionFlagsBits.EmbedLinks))
    ) {
      await replyEphemeral(
        interaction,
        "Bot に、そのチャンネルへ投稿する権限がありません（Send Messages / Embed Links が必要です）。",
      );
      return true;
    }
    await target.send(buildPlacedPanel());
    await replyEphemeral(interaction, `招待リンク発行パネルを <#${target.id}> に設置しました。`);
    return true;
  }

  return true;
}

// ------------------------------------------
// 個人パネルのボタン処理
// ------------------------------------------

// パネルは開いた本人だけが操作できる。作り直しは「確認 → 確定」の
// 2段階にし、旧リンクの破棄は確定時にだけ行う。対象外なら false。
export async function handleInviteButton(
  deps: SeitouDeps,
  interaction: ButtonInteraction,
): Promise<boolean> {
  const parsed = parseInviteButtonId(interaction.customId);
  if (!parsed || !interaction.guild) return false;
  if (interaction.user.id !== parsed.ownerId) {
    await interaction.reply({
      content:
        "このパネルはあなたのものではありません。/invite create で自分のパネルを開いてください。",
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }
  const guild = interaction.guild;
  const ownerId = parsed.ownerId;

  if (parsed.action === "regen" || parsed.action === "cancel") {
    const link = deps.store.getInviteLinkByOwner(guild.id, ownerId);
    await interaction.update(
      buildPanel({
        link,
        ownerId,
        channelId: parsed.channelId,
        confirmingRegen: parsed.action === "regen",
      }),
    );
    return true;
  }

  // create / regen-confirm は API 呼び出しを伴うため先に応答を保留する。
  await interaction.deferUpdate();
  try {
    if (parsed.action === "regen-confirm") {
      const old = deps.store.getInviteLinkByOwner(guild.id, ownerId);
      if (old) {
        await guild.invites.delete(old.code).catch(() => undefined);
        deps.store.removeInviteLink(guild.id, old.code);
      }
    }
    const link = await createUserLink(
      deps,
      guild,
      { id: ownerId, tag: interaction.user.tag },
      parsed.channelId,
    );
    await interaction.editReply(buildPanel({ link, ownerId, channelId: parsed.channelId }));
  } catch (error) {
    logger.error("invite_link_button_failed", {
      guild_id: guild.id,
      user_id: ownerId,
      error: errorMessage(error),
    });
    await interaction.followUp({
      content:
        error instanceof Error
          ? error.message
          : "招待リンクを作成できませんでした。時間をおいてもう一度お試しください。",
      flags: MessageFlags.Ephemeral,
    });
  }
  return true;
}

// ------------------------------------------
// 設置パネルのボタン処理
// ------------------------------------------

// 招待先はパネルが設置されたチャンネルにする。作成は押した本人の
// リンクとして記録され、結果は本人だけに見える形で返す。
// 対象外なら false。
export async function handleInvitePanelButton(
  deps: SeitouDeps,
  interaction: ButtonInteraction,
): Promise<boolean> {
  const parsed = parsePlacedPanelButtonId(interaction.customId);
  if (!parsed || !interaction.guild || !interaction.channelId) return false;
  const guild = interaction.guild;

  if (parsed.action === "open") {
    const link = deps.store.getInviteLinkByOwner(guild.id, interaction.user.id);
    await interaction.reply({
      ...buildPanel({ link, ownerId: interaction.user.id, channelId: interaction.channelId }),
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  // create: すでにリンクがある場合は作らず、既存リンクを本人へ返す。
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const existing = deps.store.getInviteLinkByOwner(guild.id, interaction.user.id);
  if (existing) {
    await interaction.editReply(
      `あなたの専用招待リンクはすでにあります:\n${inviteUrl(existing.code)}\n` +
        "作り直したい場合は、パネルの「自分のリンクを確認・作り直し」ボタンから行えます。",
    );
    return true;
  }
  try {
    const link = await createUserLink(
      deps,
      guild,
      { id: interaction.user.id, tag: interaction.user.tag },
      interaction.channelId,
    );
    await interaction.editReply(
      `専用招待リンクを作成しました（無期限・回数無制限）:\n${inviteUrl(link.code)}\n` +
        "このリンクから参加した人は、あなたの招待として記録されます。",
    );
  } catch (error) {
    logger.error("invite_panel_link_failed", {
      guild_id: guild.id,
      user_id: interaction.user.id,
      error: errorMessage(error),
    });
    await interaction.editReply(
      error instanceof Error
        ? error.message
        : "招待リンクを作成できませんでした。時間をおいてもう一度お試しください。",
    );
  }
  return true;
}
