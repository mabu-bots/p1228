// ==========================================
// 招待リンクの追跡エンジン（影縫側）
// ==========================================
// サーバーの招待リンク一覧を写し（スナップショット）、メンバー
// 参加の前後差分から「どのリンクが使われたか」を判定して記録し、
// /logs で設定されたチャンネルへ通知する。判定そのものの計算は
// invite.ts の純粋関数に寄せ、ここは Discord API との橋渡しに徹する。
// 移植元 invite-tracker-bot の tracker.ts から移した。
//
// スナップショットはメモリ内にだけ持つ。Bot 起動時と GuildCreate
// で全件取り直すため、永続化は不要（判断記録は DESIGN §7）。
// 通知先は移植元の単独設定ではなく、影縫の /logs 種別
// （invite_join / invite_leave / invite_create）へ統合した。

import { randomUUID } from "node:crypto";
import type { EmbedBuilder, Guild, GuildMember, Invite, PartialGuildMember } from "discord.js";
import { logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import { isTrusted } from "./deps.js";
import { getSetting } from "./settings.js";
import { sendChannelEmbed } from "./discord-ops.js";
import { errorMessage } from "./shared.js";
import { isFeatureEnabled } from "./feature-gate.js";
import {
  findUsedInvite,
  inviteCreatedNotice,
  resolveInviterId,
  type InviteSnapshotEntry,
} from "./invite.js";
import { computeStats } from "./invite.js";
import { inviteCreatedEmbed, joinEmbed, leaveEmbed } from "./invite-embeds.js";

// 通知の種別（/logs の設定キー log.<種別> に対応する）。
export type InviteLogKind = "invite_join" | "invite_leave" | "invite_create";

// ------------------------------------------
// 通知の送信
// ------------------------------------------

// /logs で設定された送信先へ Embed を送る。未設定なら何もしない。
// 送信失敗は警告ログに留め、本処理を止めない。ハンドラ（星燈側）と
// トラッカー（影縫側）の両方から使う。
export async function sendInviteLogEmbed(
  deps: SeitouDeps,
  guildId: string,
  kind: InviteLogKind,
  embed: EmbedBuilder,
): Promise<void> {
  const settings = deps.settings.getAll(guildId);
  const channelId = getSetting<string>(settings, `log.${kind}`, "");
  if (!channelId) return;
  try {
    await sendChannelEmbed(deps.client, channelId, embed);
  } catch (error) {
    logger.warn("invite_log_send_failed", {
      guild_id: guildId,
      kind,
      channel_id: channelId,
      error: errorMessage(error),
    });
  }
}

// ------------------------------------------
// スナップショット
// ------------------------------------------

// discord.js の Invite をスナップショットの形へ写す。
export function entryFromInvite(invite: Invite): InviteSnapshotEntry {
  return {
    code: invite.code,
    uses: invite.uses ?? 0,
    inviterId: invite.inviterId ?? null,
    channelId: invite.channelId ?? null,
  };
}

// 招待リンク一覧からスナップショットを作る。
export function snapshotFromInvites(invites: Iterable<Invite>): Map<string, InviteSnapshotEntry> {
  const snapshot = new Map<string, InviteSnapshotEntry>();
  for (const invite of invites) {
    snapshot.set(invite.code, entryFromInvite(invite));
  }
  return snapshot;
}

// ------------------------------------------
// 追跡エンジン
// ------------------------------------------

export class InviteTracker {
  // ギルドごとのスナップショット（コード → 状態）。メモリ内のみ。
  private readonly snapshots = new Map<string, Map<string, InviteSnapshotEntry>>();

  constructor(private readonly deps: SeitouDeps) {}

  // そのギルドで招待機能が有効かどうか。信頼済みギルドでは常時
  // 有効、未信頼ギルドでは機能ゲートで "invite" が ON の場合のみ。
  private isEnabled(guildId: string): boolean {
    if (isTrusted(this.deps, guildId)) return true;
    return isFeatureEnabled(this.deps.settings.getAll(guildId), "invite");
  }

  private snapshotFor(guildId: string): Map<string, InviteSnapshotEntry> {
    return this.snapshots.get(guildId) ?? new Map<string, InviteSnapshotEntry>();
  }

  // サーバーの招待リンク一覧を取り直してスナップショットを更新する。
  // あわせて、既に存在しないリンクの対応表を掃除する。取得が権限
  // 不足等で失敗した場合はエラーログに留めて例外を投げない（影縫に
  // Manage Guild が無い現行権限では失敗が通常状態のため、他の
  // イベント処理を巻き込まない）。
  async syncGuild(guild: Guild): Promise<void> {
    try {
      const invites = await guild.invites.fetch();
      this.snapshots.set(guild.id, snapshotFromInvites(invites.values()));
      this.pruneDeadLinks(guild.id, new Set(invites.keys()));
    } catch (error) {
      logger.error("invite_sync_failed", {
        guild_id: guild.id,
        error: errorMessage(error),
      });
    }
  }

  // 対応表のうち、サーバー側に実在しないリンクを取り除く。
  private pruneDeadLinks(guildId: string, liveCodes: ReadonlySet<string>): void {
    for (const link of this.deps.store.listInviteLinks(guildId)) {
      if (!liveCodes.has(link.code)) this.deps.store.removeInviteLink(guildId, link.code);
    }
  }

  // メンバー参加: 使われたリンクを判定して記録し、通知する。
  async handleMemberAdd(member: GuildMember): Promise<void> {
    const guild = member.guild;
    if (!this.isEnabled(guild.id)) return;
    const before = this.snapshotFor(guild.id);
    let used: InviteSnapshotEntry | null = null;
    try {
      const invites = await guild.invites.fetch();
      const after = snapshotFromInvites(invites.values());
      used = findUsedInvite(before, after);
      this.snapshots.set(guild.id, after);
      this.pruneDeadLinks(guild.id, new Set(invites.keys()));
    } catch (error) {
      // 一覧が取れなくても参加の記録自体は残す（招待者は不明になる）。
      logger.error("invite_join_detection_failed", {
        guild_id: guild.id,
        error: errorMessage(error),
      });
    }

    const inviterId = used
      ? resolveInviterId(used, this.deps.store.listInviteLinks(guild.id))
      : null;
    const joinedAt = Date.now();
    this.deps.store.recordInviteJoin({
      id: randomUUID(),
      guildId: guild.id,
      memberId: member.id,
      code: used?.code ?? null,
      inviterId,
      joinedAt,
      leftAt: null,
    });
    await sendInviteLogEmbed(
      this.deps,
      guild.id,
      "invite_join",
      joinEmbed({
        memberId: member.id,
        inviterId,
        code: used?.code ?? null,
        stats: inviterId
          ? computeStats(this.deps.store.listInviteJoins(guild.id), guild.id, inviterId)
          : null,
        at: joinedAt,
      }),
    );
  }

  // メンバー退出: 参加記録を閉じて通知する。
  async handleMemberRemove(member: GuildMember | PartialGuildMember): Promise<void> {
    const guildId = member.guild.id;
    if (!this.isEnabled(guildId)) return;
    const at = Date.now();
    const closed = this.deps.store.closeInviteJoin(guildId, member.id, at);
    await sendInviteLogEmbed(
      this.deps,
      guildId,
      "invite_leave",
      leaveEmbed({
        memberId: member.id,
        inviterId: closed?.inviterId ?? null,
        joinedAt: closed?.joinedAt ?? null,
        at,
      }),
    );
  }

  // 招待リンクが作られたらスナップショットへ足し、通知する。
  // 対応表にあるコード（/invite create の代行生成）は星燈側が
  // 持ち主つきで通知済みのため、ここでは通知しない（二重通知の防止）。
  // それ以外で Bot 自身が作ったリンクも inviteCreatedNotice が対象外
  // にする。
  async handleInviteCreate(invite: Invite): Promise<void> {
    if (!invite.guild) return;
    const guildId = invite.guild.id;
    const entry = entryFromInvite(invite);
    const snapshot = this.snapshotFor(guildId);
    snapshot.set(invite.code, entry);
    this.snapshots.set(guildId, snapshot);

    if (!this.isEnabled(guildId)) return;
    if (this.deps.store.getInviteLinkByCode(guildId, invite.code)) return;
    const notice = inviteCreatedNotice(entry, this.deps.client.user?.id ?? null);
    if (!notice) return;
    await sendInviteLogEmbed(
      this.deps,
      guildId,
      "invite_create",
      inviteCreatedEmbed({
        userId: notice.creatorId,
        viaBot: false,
        code: invite.code,
        channelId: entry.channelId,
        at: Date.now(),
      }),
    );
  }

  // 招待リンクが消されたらスナップショットと対応表から落とす。
  handleInviteDelete(invite: Invite): void {
    if (!invite.guild) return;
    const guildId = invite.guild.id;
    const snapshot = this.snapshots.get(guildId);
    if (snapshot) snapshot.delete(invite.code);
    this.deps.store.removeInviteLink(guildId, invite.code);
  }
}
