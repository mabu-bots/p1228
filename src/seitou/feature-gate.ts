// ==========================================
// 機能ゲート（未信頼ギルドのデフォルト OFF 制御）
// ==========================================
// 未信頼ギルドでは全機能がギルド単位で初期無効で、/features で
// ON にしたコマンドだけが通る。状態はギルド設定ストアのキー
// `features.enabled`（コマンド名の配列）に保存する。
// ここは純粋関数のみを持ち、信頼済みギルドでは呼び出し側が
// ゲート自体を適用しない（全て通る）。

import { getSetting, type StarSettingsMap } from "./settings.js";

// 有効化リストを保存する設定キー。
export const FEATURES_ENABLED_KEY = "features.enabled";

// ゲート対象外のコマンド（/features 自体と /ping、オーナー用
// コマンド。ハニーポットの debug-admin はゲートで塞ぐと
// 仕掛けにならない）。
export const GATE_EXEMPT_COMMANDS: readonly string[] = ["ping", "features", "debug-admin", "owner"];

// 設定から有効化済みコマンド名の一覧を取り出す（壊れた値は空扱い）。
export function enabledFeatureNames(settings: StarSettingsMap): string[] {
  const value = getSetting<unknown>(settings, FEATURES_ENABLED_KEY, []);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

// そのギルドでコマンドが有効かどうか（ゲート対象外は常に有効）。
export function isFeatureEnabled(settings: StarSettingsMap, commandName: string): boolean {
  if (GATE_EXEMPT_COMMANDS.includes(commandName)) return true;
  return enabledFeatureNames(settings).includes(commandName);
}

// 有効化リストへ追加した新しい配列を返す（重複は入れない）。
export function withFeatureEnabled(enabled: readonly string[], commandName: string): string[] {
  return enabled.includes(commandName) ? [...enabled] : [...enabled, commandName];
}

// 有効化リストから外した新しい配列を返す。
export function withFeatureDisabled(enabled: readonly string[], commandName: string): string[] {
  return enabled.filter((name) => name !== commandName);
}
