// ==========================================
// 🩺 DB ヘルス監視（プレゼンス障害表示の自動トリガー）
// ==========================================
// 🩺 SQLite DB は3 Bot 共通の唯一の状態保持依存。一定間隔で
// store.ping() を行い、失敗したら PresenceCycle の障害表示を
// 発動し、復旧したら解除する（DESIGN §6-7 の決定）。
// Discord 切断中はプレゼンス自体を表示できないため対象外。
// VOICEVOX / llama の障害はコマンド単位のエラーとして現れるため、
// Bot 全体の障害表示にはしない。
// 判定は「連続失敗回数」のしきい値制にし、瞬断で表示が点滅
// しないようにする（既定: 30秒間隔 × 連続2回失敗で発動）。

import { logger } from "./logger.js";
import type { PresenceCycle } from "./presence.js";

// ------------------------------------------
// 🩺 依存と設定
// ------------------------------------------

export interface HealthMonitorDeps {
  // 🤖 Bot の識別子（ログ用）
  botId: string;
  // 💾 疎通確認（store.ping を想定。失敗は例外）
  ping: () => void;
  // 🎮 障害表示の発動先
  presence: Pick<PresenceCycle, "setFailed">;
  // ⏱️ 監視間隔（ミリ秒。既定 30,000）
  intervalMs?: number;
  // 🔢 発動までの連続失敗回数（既定 2）
  failureThreshold?: number;
  // 🕐 タイマー差し替え（テスト用）
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

// ------------------------------------------
// 🩺 監視本体
// ------------------------------------------

export class HealthMonitor {
  private readonly intervalMs: number;
  private readonly failureThreshold: number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private timer: unknown = null;
  private consecutiveFailures = 0;
  private failed = false;

  constructor(private readonly deps: HealthMonitorDeps) {
    this.intervalMs = deps.intervalMs ?? 30_000;
    this.failureThreshold = deps.failureThreshold ?? 2;
    this.setIntervalFn =
      deps.setIntervalFn ??
      ((fn, ms) => {
        const timer = setInterval(fn, ms);
        timer.unref?.();
        return timer;
      });
    this.clearIntervalFn =
      deps.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
  }

  // 🩺 監視を開始する（二重開始は無視）。
  start(): void {
    if (this.timer !== null) return;
    this.timer = this.setIntervalFn(() => this.check(), this.intervalMs);
  }

  // 🛑 監視を止める。
  stop(): void {
    if (this.timer === null) return;
    this.clearIntervalFn(this.timer);
    this.timer = null;
  }

  // 🩺 現在の障害状態（参照用）。
  get isFailed(): boolean {
    return this.failed;
  }

  // 🩺 1回分の確認。失敗がしきい値に達したら障害表示を発動し、
  // 障害中の成功で復旧する。状態が変わるときだけログと通知を行う。
  check(): void {
    try {
      this.deps.ping();
    } catch (error) {
      this.consecutiveFailures += 1;
      logger.warn("health_check_failed", {
        bot_id: this.deps.botId,
        consecutive_failures: this.consecutiveFailures,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!this.failed && this.consecutiveFailures >= this.failureThreshold) {
        this.failed = true;
        this.deps.presence.setFailed(true);
        logger.error("health_failure_detected", {
          bot_id: this.deps.botId,
          consecutive_failures: this.consecutiveFailures,
        });
      }
      return;
    }
    if (this.failed) {
      this.failed = false;
      this.deps.presence.setFailed(false);
      logger.info("health_recovered", { bot_id: this.deps.botId });
    }
    this.consecutiveFailures = 0;
  }
}
