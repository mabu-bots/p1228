// ==========================================
// 星燈のVC自動生成（グループ c）
// ==========================================
// /vc-auto のコマンド処理と、音声イベントに連動する一時 VC の
// 生成・削除・残存掃除。旧実装（star-vc-auto.ts）の挙動をそのまま
// 移す。設定は `vcauto.lobbies` / `vcauto.temps` に保存する。
// 命名方式はロビーごとに選べる: 従来のユーザー名方式（「<名前>の
// VC」）と、夜凪運営の設計による採番方式（「〇〇の宴・壱」…、
// 生成先カテゴリーを自動で用意し、採番カウンタを `vcauto.counters`
// に永続化する）。

import type { ChatInputCommandInteraction } from "discord.js";
import { logger } from "../logger.js";
import type { SeitouDeps } from "./deps.js";
import { getSetting, type StarSettingsMap } from "./settings.js";
import { errorMessage } from "./shared.js";
import {
  createGuildCategory,
  createGuildChannel,
  deleteGuildChannel,
  findGuildCategoryByName,
  isGuildCategoryChannel,
  isNotFoundError,
  moveGuildMember,
} from "./discord-ops.js";
import { replyEphemeral } from "./reply.js";

// ------------------------------------------
// 型
// ------------------------------------------

export interface VcAutoLobby {
  lobby_id: string;
  category_id: string;
  // 命名方式。"numbered" が採番方式、それ以外（未設定を含む）は
  // 従来のユーザー名方式として扱う（旧形式の記録との互換のため）。
  mode?: string;
  // 採番方式のベース名（生成先カテゴリー名を兼ねる。例: 〇〇の宴）。
  base_name?: string;
  // 採番方式で解決済みの生成先カテゴリー ID。カテゴリーが削除・
  // 改名された場合は名前から引き直す。
  target_category_id?: string;
}

export interface VcAutoTemp {
  channel_id: string;
  owner_id: string;
}

// 一時 VC の名前（「<名前>のVC」。名前が空なら「専用VC」）。
export function tempVoiceChannelName(username: string): string {
  const cleaned = username.replace(/\s+/g, " ").trim().slice(0, 80);
  return cleaned ? `${cleaned}のVC` : "専用VC";
}

// ------------------------------------------
// 採番方式（〇〇の宴・壱…）の純粋ロジック
// ------------------------------------------

const KANJI_DIGITS = ["", "壱", "弐", "参", "肆", "伍", "陸", "漆", "捌", "玖"];
const KANJI_UNITS = ["", "拾", "百", "千"];

// 万未満の数を漢数字にする。拾・百・千の位は 1 のときに数字を
// 省く（10 は壱拾でなく拾、100 は百、1000 は千）。
function kanjiBelowMan(value: number): string {
  let result = "";
  let rest = value;
  for (let place = 3; place >= 1; place--) {
    const unit = 10 ** place;
    const digit = Math.floor(rest / unit);
    rest %= unit;
    if (digit === 1) result += KANJI_UNITS[place];
    else if (digit > 1) result += KANJI_DIGITS[digit] + KANJI_UNITS[place];
  }
  if (rest > 0) result += KANJI_DIGITS[rest];
  return result;
}

// 正の整数を漢数字表記にする（1→壱、10→拾、11→拾壱、20→弐拾、
// 99→玖拾玖、100→百、101→百壱、10000→万）。採番方式の VC 名に使う。
export function toKanjiNumeral(value: number): string {
  if (!Number.isInteger(value) || value <= 0) return String(value);
  const man = Math.floor(value / 10000);
  const rest = value % 10000;
  // 万の位も 1 のときは数字を省く（10000 は壱万でなく万）。
  const head = man === 1 ? "万" : man > 1 ? `${kanjiBelowMan(man)}万` : "";
  return head + kanjiBelowMan(rest);
}

// ロビー名「〇〇の門」から採番方式のベース名「〇〇の宴」を導く。
// 「の門」で終わらない名前からは導けないため null を返す
// （その場合は /vc-auto set の base オプションで明示する）。
export function deriveBanquetBaseName(lobbyName: string): string | null {
  const suffix = "の門";
  if (!lobbyName.endsWith(suffix)) return null;
  const head = lobbyName.slice(0, -suffix.length);
  if (!head) return null;
  return `${head}の宴`;
}

// 採番方式の一時 VC 名（「ベース名・漢数字」）。
export function numberedVoiceChannelName(baseName: string, number: number): string {
  return `${baseName}・${toKanjiNumeral(number)}`;
}

// ロビーごとの採番カウンタ（ロビー ID → 最後に使った番号）。
export type VcAutoCounters = Record<string, number>;

// ロビーの次番号を取り出す。返す number は未使用の番号、counters は
// 保存し直すべきカウンタ全体。カウンタは「最後に使った番号」を
// 永続化する単調増加方式で、VC が消えて欠番になっても番号は
// 再利用しない。再起動をまたいでも保存値からそのまま続く。
export function takeNextVcNumber(
  counters: VcAutoCounters,
  lobbyId: string,
): { number: number; counters: VcAutoCounters } {
  const used = counters[lobbyId];
  const number = (typeof used === "number" && Number.isInteger(used) && used > 0 ? used : 0) + 1;
  return { number, counters: { ...counters, [lobbyId]: number } };
}

function lobbiesOf(settings: StarSettingsMap): VcAutoLobby[] {
  return getSetting<VcAutoLobby[]>(settings, "vcauto.lobbies", []);
}

function tempsOf(settings: StarSettingsMap): VcAutoTemp[] {
  return getSetting<VcAutoTemp[]>(settings, "vcauto.temps", []);
}

function countersOf(settings: StarSettingsMap): VcAutoCounters {
  return getSetting<VcAutoCounters>(settings, "vcauto.counters", {});
}

// ------------------------------------------
// コマンド処理
// ------------------------------------------

// グループ (c) のコマンドなら処理して true を返す。
export async function handleVcAutoCommand(
  deps: SeitouDeps,
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  if (interaction.commandName !== "vc-auto") return false;
  const guildId = interaction.guildId!;
  const sub = interaction.options.getSubcommand();
  const settings = deps.settings.getAll(guildId);
  const lobbies = lobbiesOf(settings);
  let message: string;

  if (sub === "set") {
    const lobby = interaction.options.getChannel("lobby", true);
    const category = interaction.options.getChannel("category");
    const mode = interaction.options.getString("mode") ?? "username";
    const lobbyName = (lobby as { name?: string }).name ?? "";
    const lobbyParent = (lobby as { parentId?: string | null }).parentId ?? null;
    // 生成先カテゴリー: 明示指定が無ければロビーの親カテゴリーで
    // 代用する。採番方式では生成先カテゴリーを別に用意するため、
    // ここで決まるカテゴリーはフォールバック先として使う。
    const categoryId = category?.id ?? lobbyParent ?? "";
    if (mode === "numbered") {
      const specified = interaction.options.getString("base")?.trim() ?? "";
      const baseName = specified || deriveBanquetBaseName(lobbyName) || "";
      if (!baseName) {
        message =
          "採番方式では、ロビー名が「〇〇の門」の形でないとベース名を決められません。" +
          "base オプションでベース名（例: 〇〇の宴）を指定してください。";
        await replyEphemeral(interaction, message, {
          fingerprint: true,
          untrusted: !deps.store.isTrustedGuild(guildId),
        });
        return true;
      }
      const next: VcAutoLobby[] = [
        ...lobbies.filter((entry) => entry.lobby_id !== lobby.id),
        {
          lobby_id: lobby.id,
          category_id: categoryId,
          mode: "numbered",
          base_name: baseName,
        },
      ];
      deps.settings.set(guildId, "vcauto.lobbies", next);
      message =
        `ロビー <#${lobby.id}> を採番方式で登録しました。参加するとカテゴリー「${baseName}」` +
        `（無ければ自動作成）に「${baseName}・壱」から順に採番したVCを自動生成し、空になると削除します。`;
    } else {
      if (!categoryId) {
        message =
          "生成先カテゴリーを指定してください（category オプション、またはカテゴリー配下のロビーを選んでください）。";
        await replyEphemeral(interaction, message, {
          fingerprint: true,
          untrusted: !deps.store.isTrustedGuild(guildId),
        });
        return true;
      }
      const next: VcAutoLobby[] = [
        ...lobbies.filter((entry) => entry.lobby_id !== lobby.id),
        { lobby_id: lobby.id, category_id: categoryId },
      ];
      deps.settings.set(guildId, "vcauto.lobbies", next);
      message = `ロビー <#${lobby.id}> を登録しました。参加すると専用VCを自動生成し、空になると削除します。`;
    }
  } else if (sub === "remove") {
    const lobby = interaction.options.getChannel("lobby", true);
    deps.settings.set(
      guildId,
      "vcauto.lobbies",
      lobbies.filter((entry) => entry.lobby_id !== lobby.id),
    );
    message = `ロビー <#${lobby.id}> の登録を解除しました。`;
  } else {
    const temps = tempsOf(settings);
    const counters = countersOf(settings);
    const lobbyText = lobbies.length
      ? lobbies
          .map((entry) => {
            if (entry.mode === "numbered" && entry.base_name) {
              const used = counters[entry.lobby_id];
              const nextNumber =
                typeof used === "number" && Number.isInteger(used) && used > 0 ? used + 1 : 1;
              return (
                `<#${entry.lobby_id}> → カテゴリー「${entry.base_name}」（採番方式、` +
                `次は「${numberedVoiceChannelName(entry.base_name, nextNumber)}」）`
              );
            }
            return `<#${entry.lobby_id}> → カテゴリー <#${entry.category_id}>`;
          })
          .join("\n")
      : "なし";
    const tempText = temps.length
      ? temps.map((entry) => `<#${entry.channel_id}>（<@${entry.owner_id}>）`).join("\n")
      : "なし";
    message = `**ロビー登録**\n${lobbyText}\n**生成中の一時VC**\n${tempText}`;
  }
  await replyEphemeral(interaction, message, {
    fingerprint: true,
    untrusted: !deps.store.isTrustedGuild(guildId),
  });
  return true;
}

// ------------------------------------------
// 一時 VC の削除
// ------------------------------------------

// 一時VCを削除する。成功（または既に存在しない）場合は記録から
// 取り除いた配列を返し、削除できなかった場合は元の配列をそのまま
// 返す（記録を残し、次回の掃除で再試行する）。
async function deleteVcAutoTemp(
  deps: SeitouDeps,
  guildId: string,
  temps: VcAutoTemp[],
  channelId: string,
): Promise<VcAutoTemp[]> {
  try {
    await deleteGuildChannel(deps.client, channelId);
    return temps.filter((entry) => entry.channel_id !== channelId);
  } catch (error) {
    if (isNotFoundError(error)) return temps.filter((entry) => entry.channel_id !== channelId);
    logger.error("vcauto_delete_failed", {
      guild_id: guildId,
      channel_id: channelId,
      error: errorMessage(error),
    });
    return temps;
  }
}

// 残存掃除: 過去の失敗で空のまま残った一時VCを、再起動を待たずに
// 音声イベントのタイミングで回収する。所有者がロビーにいる一時VCは、
// 移動が音声イベントとして未着の可能性があるため対象にしない。
async function sweepVcAutoTemps(
  deps: SeitouDeps,
  guildId: string,
  temps: VcAutoTemp[],
  exclude: Set<string>,
  lobbyIds: Set<string>,
): Promise<VcAutoTemp[]> {
  let result = temps;
  for (const temp of temps) {
    if (exclude.has(temp.channel_id)) continue;
    if (deps.state.countOccupants(guildId, temp.channel_id) > 0) continue;
    const ownerChannel = deps.state.voiceChannels.get(`${guildId}:${temp.owner_id}`) ?? "";
    if (lobbyIds.has(ownerChannel)) continue;
    const remaining = await deleteVcAutoTemp(deps, guildId, result, temp.channel_id);
    if (remaining !== result) {
      result = remaining;
      logger.info("vcauto_stale_channel_deleted", {
        guild_id: guildId,
        channel_id: temp.channel_id,
      });
    }
  }
  return result;
}

// ------------------------------------------
// 音声イベント連動
// ------------------------------------------

// 採番方式の生成先カテゴリーを解決する。解決済み ID が現存すれば
// それを使い、無ければベース名と同名のカテゴリーを探し、それも
// 無ければ作成する（解決結果はロビー記録に保存する）。権限不足等で
// 解決できない場合は落とさず、登録時のカテゴリー（通常はロビーの
// 親カテゴリー）へフォールバックしてログに残す。生成先カテゴリー
// 自体は、空になっても削除しない（掃除の対象は VC だけ）。
async function resolveNumberedCategory(
  deps: SeitouDeps,
  guildId: string,
  lobby: VcAutoLobby,
  lobbies: VcAutoLobby[],
): Promise<string | undefined> {
  const fallback = lobby.category_id || undefined;
  const baseName = lobby.base_name;
  if (!baseName) return fallback;
  try {
    if (
      lobby.target_category_id &&
      (await isGuildCategoryChannel(deps.client, lobby.target_category_id))
    ) {
      return lobby.target_category_id;
    }
    const found = await findGuildCategoryByName(deps.client, guildId, baseName);
    const targetId = found
      ? found.id
      : (await createGuildCategory(deps.client, guildId, baseName)).id;
    if (targetId !== lobby.target_category_id) {
      const updated: VcAutoLobby = { ...lobby, target_category_id: targetId };
      deps.settings.set(
        guildId,
        "vcauto.lobbies",
        lobbies.map((entry) => (entry.lobby_id === lobby.lobby_id ? updated : entry)),
      );
      lobby.target_category_id = targetId;
      logger.info("vcauto_category_resolved", {
        guild_id: guildId,
        lobby_id: lobby.lobby_id,
        category_id: targetId,
        created: !found,
      });
    }
    return targetId;
  } catch (error) {
    logger.warn("vcauto_category_fallback", {
      guild_id: guildId,
      lobby_id: lobby.lobby_id,
      error: errorMessage(error),
    });
    return fallback;
  }
}

// ロビー参加での生成、空になった一時 VC の削除、残存掃除を行う。
export async function handleVcAutoVoice(
  deps: SeitouDeps,
  guildId: string,
  userId: string,
  oldChannel: string,
  newChannel: string,
  settings: StarSettingsMap,
): Promise<void> {
  const lobbies = lobbiesOf(settings);
  let temps = tempsOf(settings);
  let tempsDirty = false;

  // ロビーへ参加したら一時VCを作って移動する。
  if (newChannel && newChannel !== oldChannel) {
    const lobby = lobbies.find((entry) => entry.lobby_id === newChannel);
    if (lobby && !temps.some((entry) => entry.owner_id === userId)) {
      const username = deps.state.memberName(guildId, userId, "メンバー");
      let channelName = tempVoiceChannelName(username);
      let parentId: string | undefined = lobby.category_id || undefined;
      if (lobby.mode === "numbered" && lobby.base_name) {
        // 採番は先にカウンタを進めて保存してから行う。生成に失敗
        // しても欠番になるだけで、番号の再利用は起きない。
        const taken = takeNextVcNumber(
          deps.settings.get<VcAutoCounters>(guildId, "vcauto.counters", {}),
          lobby.lobby_id,
        );
        deps.settings.set(guildId, "vcauto.counters", taken.counters);
        channelName = numberedVoiceChannelName(lobby.base_name, taken.number);
        parentId = await resolveNumberedCategory(deps, guildId, lobby, lobbies);
      }
      let createdId = "";
      try {
        const created = await createGuildChannel(deps.client, guildId, {
          name: channelName,
          type: 2,
          parentId,
        });
        createdId = created.id;
        temps = [...temps, { channel_id: created.id, owner_id: userId }];
        deps.settings.set(guildId, "vcauto.temps", temps);
        try {
          await moveGuildMember(deps.client, guildId, userId, created.id);
          logger.info("vcauto_channel_created", {
            guild_id: guildId,
            user_id: userId,
            channel_id: created.id,
            channel_name: channelName,
          });
        } catch (moveError) {
          // 作成はできたが移動できなかった場合は、その場で削除して
          // 回収する。削除もできなければ記録を残し、次回の掃除
          // （音声イベント時・GuildCreate 時）で回収する。
          logger.warn("vcauto_move_failed", {
            guild_id: guildId,
            user_id: userId,
            channel_id: createdId,
            error: errorMessage(moveError),
          });
          const remaining = await deleteVcAutoTemp(deps, guildId, temps, createdId);
          if (remaining !== temps) {
            temps = remaining;
            tempsDirty = true;
            logger.info("vcauto_orphan_channel_deleted", {
              guild_id: guildId,
              user_id: userId,
              channel_id: createdId,
            });
          }
        }
      } catch (error) {
        logger.error("vcauto_create_failed", {
          guild_id: guildId,
          user_id: userId,
          channel_id: createdId,
          error: errorMessage(error),
        });
        // 作成後に記録できなかったチャンネルも、可能な範囲で回収を試みる。
        if (createdId) {
          const remaining = await deleteVcAutoTemp(deps, guildId, temps, createdId);
          if (remaining !== temps) {
            temps = remaining;
            tempsDirty = true;
          }
        }
      }
    }
  }

  // 一時VCが空になったら削除する（退出・移動の両方を対象にする）。
  if (
    oldChannel &&
    oldChannel !== newChannel &&
    temps.some((entry) => entry.channel_id === oldChannel)
  ) {
    if (deps.state.countOccupants(guildId, oldChannel) === 0) {
      const remaining = await deleteVcAutoTemp(deps, guildId, temps, oldChannel);
      if (remaining !== temps) {
        temps = remaining;
        tempsDirty = true;
        logger.info("vcauto_channel_deleted", { guild_id: guildId, channel_id: oldChannel });
      }
    }
  }

  // 残存掃除: このイベントに関係しない空の一時VCを回収する。
  const swept = await sweepVcAutoTemps(
    deps,
    guildId,
    temps,
    new Set([oldChannel, newChannel]),
    new Set(lobbies.map((entry) => entry.lobby_id)),
  );
  if (swept !== temps) {
    temps = swept;
    tempsDirty = true;
  }

  if (tempsDirty) deps.settings.set(guildId, "vcauto.temps", temps);
}

// 再起動後（GuildCreate 時）に残った空の一時VCを掃除する。
export async function cleanupStaleTemps(deps: SeitouDeps, guildId: string): Promise<void> {
  try {
    const settings = deps.settings.getAll(guildId);
    const temps = tempsOf(settings);
    if (temps.length === 0) return;
    const remaining: VcAutoTemp[] = [];
    for (const temp of temps) {
      if (deps.state.countOccupants(guildId, temp.channel_id) > 0) {
        remaining.push(temp);
        continue;
      }
      try {
        await deleteGuildChannel(deps.client, temp.channel_id);
        logger.info("vcauto_stale_channel_deleted", {
          guild_id: guildId,
          channel_id: temp.channel_id,
        });
      } catch (error) {
        // 既に削除済みなら掃除完了として扱い、それ以外は次回に再試行する。
        if (isNotFoundError(error)) continue;
        logger.warn("vcauto_cleanup_failed", {
          guild_id: guildId,
          channel_id: temp.channel_id,
          error: errorMessage(error),
        });
        remaining.push(temp);
      }
    }
    if (remaining.length !== temps.length) deps.settings.set(guildId, "vcauto.temps", remaining);
  } catch (error) {
    logger.warn("vcauto_cleanup_skipped", { guild_id: guildId, error: errorMessage(error) });
  }
}
