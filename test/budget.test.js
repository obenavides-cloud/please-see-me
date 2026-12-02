import test from "node:test";
import assert from "node:assert/strict";
import { getBudget, getSessionCost, getStopAt } from "../server/budget.js";

test("budget accounts previous recorded usage and accepts configured limits above US$6", () => {
  assert.deepEqual(getBudget(6, [{ costUsd: 1.25 }, { costUsd: 0.75 }]), {
    maxBudgetUsd: 6,
    spentUsd: 2,
    remainingUsd: 4
  });
  assert.equal(getBudget(15, []).maxBudgetUsd, 15);
});

test("auto-stop reserves two minutes and estimated session cost uses elapsed time", () => {
  const start = "2026-01-01T00:00:00.000Z";
  const stopAtMs = Date.parse(getStopAt(start, 6, 0.71));
  assert.equal(stopAtMs - Date.parse(start), Math.floor((6 / 0.71 * 3600 - 120) * 1000));
  assert.deepEqual(
    getSessionCost({ startedAt: start, hourlyRateUsd: 0.71 }, new Date("2026-01-01T01:00:00.000Z")),
    { seconds: 3600, costUsd: 0.71 }
  );
  assert.deepEqual(
    getSessionCost({
      startedAt: start,
      hourlyRateUsd: 0.4,
      rateSegments: [
        {
          podId: "old-pod",
          startedAt: start,
          stoppedAt: "2026-01-01T00:30:00.000Z",
          hourlyRateUsd: 0.7
        },
        { podId: "new-pod", startedAt: "2026-01-01T00:30:00.000Z", hourlyRateUsd: 0.4 }
      ]
    }, new Date("2026-01-01T01:00:00.000Z")),
    { seconds: 3600, costUsd: 0.55 }
  );
  assert.throws(() => getStopAt(start, 0.01, 0.71), /safety margin/);
});
