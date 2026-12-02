// ==========================================
// 🧪 DB ヘルス監視のテスト
// ==========================================
// 🩺 ping の成功・失敗を差し替えて、障害表示の発動（連続失敗の
// しきい値）と復旧解除、開始・停止を検証する。
import assert from "node:assert/strict";
import { test } from "node:test";
import { HealthMonitor } from "../src/health.js";

function makeMonitor(ping: () => void): {
  monitor: HealthMonitor;
  states: boolean[];
  timers: { fn: (() => void) | null; cleared: boolean };
} {
  const states: boolean[] = [];
  const timers: { fn: (() => void) | null; cleared: boolean } = { fn: null, cleared: false };
  const monitor = new HealthMonitor({
    botId: "general",
    ping,
    presence: { setFailed: (failed: boolean) => states.push(failed) },
    setIntervalFn: (fn) => {
      timers.fn = fn;
      return "timer";
    },
    clearIntervalFn: () => {
      timers.cleared = true;
    },
  });
  return { monitor, states, timers };
}

test("a single failure does not trigger the failure display", () => {
  let fail = true;
  const { monitor, states } = makeMonitor(() => {
    if (fail) throw new Error("db gone");
  });
  monitor.check();
  assert.equal(monitor.isFailed, false);
  assert.deepEqual(states, []);
  fail = false;
  monitor.check();
  assert.equal(monitor.isFailed, false);
});

test("two consecutive failures trigger, recovery clears exactly once", () => {
  let fail = true;
  const { monitor, states } = makeMonitor(() => {
    if (fail) throw new Error("db gone");
  });
  monitor.check();
  monitor.check();
  assert.equal(monitor.isFailed, true);
  monitor.check();
  assert.deepEqual(states, [true]);
  fail = false;
  monitor.check();
  assert.equal(monitor.isFailed, false);
  monitor.check();
  assert.deepEqual(states, [true, false]);
});

test("start registers the interval once and stop clears it", () => {
  const { monitor, timers } = makeMonitor(() => undefined);
  monitor.start();
  monitor.start();
  assert.ok(timers.fn);
  monitor.stop();
  assert.equal(timers.cleared, true);
});
