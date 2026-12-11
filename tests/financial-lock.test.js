import assert from "node:assert/strict";
import test from "node:test";

import {
  financialLockKey,
  withFinancialLock,
} from "../src/closings/service.js";

test("financial lock menolak transaction client tanpa $queryRaw", async () => {
  let callbackCalled = false;

  await assert.rejects(
    withFinancialLock(
      {},
      "outlet-without-lock",
      async () => {
        callbackCalled = true;
      },
    ),
    /Financial lock requires a transaction client/,
  );

  assert.equal(callbackCalled, false);
});

test("financial lock menghentikan callback ketika advisory lock gagal", async () => {
  const expectedError = new Error("Simulated PostgreSQL lock failure");
  let callbackCalled = false;

  const tx = {
    async $queryRaw() {
      throw expectedError;
    },
  };

  await assert.rejects(
    withFinancialLock(tx, "outlet-lock-error", async () => {
      callbackCalled = true;
    }),
    (error) => error === expectedError,
  );

  assert.equal(callbackCalled, false);
});

test("financial lock menjalankan callback setelah lock diperoleh", async () => {
  let lockAcquired = false;

  const tx = {
    async $queryRaw(strings, lockKey) {
      assert.match(strings.join("?"), /pg_advisory_xact_lock/);
      assert.equal(lockKey, financialLockKey("outlet-lock-success"));
      lockAcquired = true;
    },
  };

  const result = await withFinancialLock(
    tx,
    "outlet-lock-success",
    async () => {
      assert.equal(lockAcquired, true);
      return "transaction-success";
    },
  );

  assert.equal(result, "transaction-success");
});
