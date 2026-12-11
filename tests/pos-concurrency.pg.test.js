// pos-concurrency.pg.test.js
// Integration test untuk transaction-level advisory lock PostgreSQL.
// Menguji locking yang digunakan POS, closing, QRIS, dan expense.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { PrismaClient } from "@prisma/client";

import {
  financialLockKey,
  withFinancialLock,
} from "../src/closings/service.js";

import {
  resolveTestDatabase,
} from "./helpers/pg-test-guard.js";

// Jangan jalankan integrasi PostgreSQL pada npm test biasa: laporkan sebagai
// skip, bukan lulus diam-diam.
const pgEnabled = process.env.REQUIRE_PG_TESTS === "1";
if (pgEnabled) {
  // Validasi target database sebelum membuat koneksi; gagal keras bila salah.
  resolveTestDatabase(process.env);
}

const dbUrl = process.env.TEST_DATABASE_URL;

const prisma = pgEnabled
  ? new PrismaClient({
      datasources: {
        db: { url: dbUrl },
      },
    })
  : null;

// Observer memakai connection pool terpisah agar dapat memeriksa
// pg_stat_activity saat transaksi utama sedang menunggu advisory lock.
const observer = pgEnabled
  ? new PrismaClient({
      datasources: {
        db: { url: dbUrl },
      },
    })
  : null;

const suite = pgEnabled ? describe : describe.skip;

function deferred() {
  let resolve;

  const promise = new Promise((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function waitWithTimeout(promise, ms, message) {
  let timer;

  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAdvisoryLockWait(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const rows = await observer.$queryRaw`
      SELECT wait_event_type, wait_event
      FROM pg_stat_activity
      WHERE pid = ${pid}
    `;

    const activity = rows[0];

    if (
      activity?.wait_event_type === "Lock" &&
      activity?.wait_event === "advisory"
    ) {
      return;
    }

    await sleep(25);
  }

  throw new Error(
    `Backend PostgreSQL ${pid} tidak terdeteksi menunggu advisory lock.`
  );
}

async function assertLockAvailable(outletId) {
  const lockKey = financialLockKey(outletId);

  const rows = await observer.$queryRaw`
    SELECT pg_try_advisory_xact_lock(${lockKey}) AS acquired
  `;

  assert.equal(
    rows[0]?.acquired,
    true,
    `Advisory lock outlet ${outletId} masih tertahan setelah transaksi selesai.`
  );
}

async function assertTransactionsSucceeded(transactions) {
  const results = await Promise.allSettled(transactions);

  const failure = results.find((result) => result.status === "rejected");

  if (failure) {
    throw failure.reason;
  }
}

const raceIterationsRaw = process.env.PG_RACE_ITERATIONS ?? "1";
if (!/^[1-9]\d*$/.test(raceIterationsRaw) || Number(raceIterationsRaw) > 100) {
  throw new Error("PG_RACE_ITERATIONS harus berupa bilangan bulat 1-100.");
}
const raceIterations = Number(raceIterationsRaw);
suite("Outlet financial advisory lock (PostgreSQL)", () => {
  before(async () => {
    await prisma.$connect();
    await observer.$connect();
  });

  after(async () => {
    await Promise.all([
      prisma.$disconnect(),
      observer.$disconnect(),
    ]);
  });

  for (let iteration = 1; iteration <= raceIterations; iteration += 1) {
    it(`menserialisasi dua transaksi pada outlet yang sama (putaran ${iteration}/${raceIterations})`, async () => {
      const outletId = `lock-same-${randomUUID()}`;

      const firstEntered = deferred();
      const secondAttempting = deferred();
      const firstHold = deferred();

      let secondEntered = false;
      let secondPromise;
      let testError;

      const firstPromise = prisma.$transaction(async (tx) => {
        return withFinancialLock(tx, outletId, async () => {
          firstEntered.resolve();
          await firstHold.promise;
        });
      });

      // Menangani rejection selama test masih berjalan.
      void firstPromise.catch(() => {});

      try {
        await waitWithTimeout(
          firstEntered.promise,
          5000,
          "Transaksi pertama tidak berhasil memperoleh lock."
        );

        secondPromise = prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw`
            SELECT pg_backend_pid() AS pid
          `;

          secondAttempting.resolve(Number(rows[0].pid));

          return withFinancialLock(tx, outletId, async () => {
            secondEntered = true;
          });
        });

        void secondPromise.catch(() => {});

        const secondPid = await waitWithTimeout(
          secondAttempting.promise,
          5000,
          "Transaksi kedua tidak berhasil dimulai."
        );

        // Pastikan transaksi kedua benar-benar sedang menunggu
        // advisory lock PostgreSQL, bukan sekadar belum dijalankan.
        await waitForAdvisoryLockWait(secondPid);

        assert.equal(
          secondEntered,
          false,
          "Transaksi kedua masuk critical section sebelum lock pertama dilepas."
        );
      } catch (error) {
        testError = error;
      } finally {
        firstHold.resolve();
      }

      await assertTransactionsSucceeded([
        firstPromise,
        ...(secondPromise ? [secondPromise] : []),
      ]);

      if (testError) {
        throw testError;
      }

      assert.equal(
        secondEntered,
        true,
        "Transaksi kedua tidak masuk setelah lock pertama dilepas."
      );
    });

    it(`tidak memblokir transaksi pada outlet yang berbeda (putaran ${iteration}/${raceIterations})`, async () => {
      const outletA = `lock-outlet-a-${randomUUID()}`;
      const outletB = `lock-outlet-b-${randomUUID()}`;

      const firstEntered = deferred();
      const secondEntered = deferred();
      const firstHold = deferred();

      let secondPromise;
      let enteredBeforeRelease = false;
      let testError;

      const firstPromise = prisma.$transaction(async (tx) => {
        return withFinancialLock(tx, outletA, async () => {
          firstEntered.resolve();
          await firstHold.promise;
        });
      });

      void firstPromise.catch(() => {});

      try {
        await waitWithTimeout(
          firstEntered.promise,
          5000,
          "Transaksi pertama tidak berhasil memperoleh lock."
        );

        secondPromise = prisma.$transaction(async (tx) => {
          return withFinancialLock(tx, outletB, async () => {
            secondEntered.resolve();
          });
        });

        void secondPromise.catch(() => {});

        await waitWithTimeout(
          secondEntered.promise,
          3000,
          "Transaksi outlet berbeda terblokir oleh lock outlet pertama."
        );

        enteredBeforeRelease = true;
      } catch (error) {
        testError = error;
      } finally {
        firstHold.resolve();
      }

      await assertTransactionsSucceeded([
        firstPromise,
        ...(secondPromise ? [secondPromise] : []),
      ]);

      if (testError) {
        throw testError;
      }

      assert.equal(
        enteredBeforeRelease,
        true,
        "Outlet berbeda seharusnya dapat memperoleh lock sendiri."
      );
    });

  }

  it("melepas advisory lock setelah transaksi commit", async () => {
    const outletId = `lock-commit-${randomUUID()}`;

    await prisma.$transaction(async (tx) => {
      await withFinancialLock(tx, outletId, async () => {
        return "committed";
      });
    });

    await assertLockAvailable(outletId);
  });

  it("melepas advisory lock setelah transaksi rollback", async () => {
    const outletId = `lock-rollback-${randomUUID()}`;

    await assert.rejects(
      prisma.$transaction(async (tx) => {
        return withFinancialLock(tx, outletId, async () => {
          throw new Error("FORCE_ROLLBACK_TEST");
        });
      }),
      /FORCE_ROLLBACK_TEST/
    );

    await assertLockAvailable(outletId);
  });
});
