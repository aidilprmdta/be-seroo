// seed-e2e-credentials.test.js — regresi SEC-1: password akun seed E2E wajib
// berasal dari environment variable; tidak ada hardcoded password atau fallback.
import assert from "node:assert/strict";
import test from "node:test";
import {
  TEST_USERS,
  SEED_PASSWORD_MIN_LENGTH,
  resolveSeedUserPasswords,
  seedE2eData,
  assertSafeDatabaseForSeed,
} from "../prisma/seed-e2e.js";

const FULL_ENV = {
  SEED_E2E_ADMIN_PUSAT_PASSWORD: "unit-test-admin-pass",
  SEED_E2E_OWNER_MITRA_PASSWORD: "unit-test-owner-pass",
  SEED_E2E_MANAGER_RUMBAI_PASSWORD: "unit-test-manager-rumbai-pass",
  SEED_E2E_CREW_RUMBAI_PASSWORD: "unit-test-crew-rumbai-pass",
  SEED_E2E_MANAGER_PANAM_PASSWORD: "unit-test-manager-panam-pass",
  SEED_E2E_CREW_PANAM_PASSWORD: "unit-test-crew-panam-pass",
};

// Prisma palsu yang mencatat setiap tabel yang ditulis. Tidak menyentuh database.
function createWriteRecorder() {
  const writes = [];
  const prisma = new Proxy(
    {},
    {
      get: (_target, table) => ({
        upsert: async () => {
          writes.push(String(table));
          return { id: `fake-${String(table)}` };
        },
      }),
    },
  );
  return { prisma, writes };
}

test("SEC-1: TEST_USERS tidak memuat field password dan memakai env var per akun", () => {
  const envVars = TEST_USERS.map((user) => user.passwordEnvVar);
  assert.equal(envVars.length, 6);
  assert.equal(new Set(envVars).size, 6, "env var per akun harus unik");
  for (const user of TEST_USERS) {
    assert.equal(Object.prototype.hasOwnProperty.call(user, "password"), false);
    assert.match(user.passwordEnvVar, /^SEED_E2E_[A-Z0-9_]+_PASSWORD$/);
  }
});

test("SEC-1: seed gagal aman sebelum menulis apa pun bila env var tidak tersedia", async () => {
  const { prisma, writes } = createWriteRecorder();
  await assert.rejects(
    () => seedE2eData(prisma, { env: {} }),
    (error) => {
      assert.match(error.message, /AKSES DITOLAK/);
      for (const user of TEST_USERS) {
        assert.ok(
          error.message.includes(user.passwordEnvVar),
          `pesan wajib menyebut nama env var ${user.passwordEnvVar}`,
        );
      }
      return true;
    },
  );
  assert.equal(writes.length, 0, "tidak boleh ada penulisan sebelum validasi lolos");
});

test("SEC-1: env var kosong atau whitespace dianggap tidak tersedia", () => {
  const emptyEnv = { ...FULL_ENV, SEED_E2E_CREW_RUMBAI_PASSWORD: "" };
  assert.throws(() => resolveSeedUserPasswords(emptyEnv), /SEED_E2E_CREW_RUMBAI_PASSWORD/);
  const blankEnv = { ...FULL_ENV, SEED_E2E_OWNER_MITRA_PASSWORD: "   " };
  assert.throws(() => resolveSeedUserPasswords(blankEnv), /SEED_E2E_OWNER_MITRA_PASSWORD/);
});

test("SEC-1: password lebih pendek dari batas minimum ditolak tanpa membocorkan nilainya", () => {
  const short = "pendek";
  const env = { ...FULL_ENV, SEED_E2E_MANAGER_PANAM_PASSWORD: short };
  try {
    resolveSeedUserPasswords(env);
    assert.fail("harus melempar error untuk password terlalu pendek");
  } catch (error) {
    assert.match(error.message, new RegExp(`minimal ${SEED_PASSWORD_MIN_LENGTH} karakter`));
    assert.ok(error.message.includes("SEED_E2E_MANAGER_PANAM_PASSWORD"));
    assert.equal(error.message.includes(short), false, "nilai password tidak boleh tercetak");
  }
});

test("SEC-1: password diproses melalui hashing dari env, bukan nilai hardcoded", async () => {
  const { prisma } = createWriteRecorder();
  const hashed = [];
  const logs = [];
  const originalInfo = console.info;
  const originalError = console.error;
  console.info = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));

  try {
    const summary = await seedE2eData(prisma, {
      env: FULL_ENV,
      hashPasswordFn: async (value) => {
        hashed.push(value);
        return `hash-of-${value.length}`;
      },
    });
    assert.equal(summary.users, 6);
  } finally {
    console.info = originalInfo;
    console.error = originalError;
  }

  assert.equal(hashed.length, 6);
  assert.deepEqual([...hashed].sort(), Object.values(FULL_ENV).sort());
  const joinedLogs = logs.join("\n");
  for (const value of Object.values(FULL_ENV)) {
    assert.equal(joinedLogs.includes(value), false, "password tidak boleh masuk log");
  }
});

test("SEC-1: guard database production tetap aktif", () => {
  assert.throws(
    () =>
      assertSafeDatabaseForSeed("postgresql://u:p@prod-db.seroo.id:5432/seroo_prod", {
        DEPLOYMENT_ENV: "production",
        ALLOW_STAGING_SEED: "true",
      }),
    /production/i,
  );
});
