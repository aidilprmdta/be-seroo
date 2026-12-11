// pg-test-guard.test.js
// Unit tests untuk PostgreSQL integration test guard.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  resolveTestDatabase,
  parseRaceIterations,
  summarizeTap,
  assertPgRunSucceeded,
} from "./helpers/pg-test-guard.js";

const VALID_URL =
  "postgresql://tester:dummy@127.0.0.1:5433/sero_staging_fresh_verify";

describe("pg-test-guard", () => {
  describe("resolveTestDatabase", () => {
    it("menerima database pengujian lokal yang diizinkan", () => {
      const db = resolveTestDatabase({
        TEST_DATABASE_URL: VALID_URL,
      });

      assert.equal(db.dbName, "sero_staging_fresh_verify");
      assert.equal(db.host, "127.0.0.1");
      assert.equal(db.port, 5433);
      assert.equal(db.user, "tester");
    });

    it("menerima scheme postgres://", () => {
      const db = resolveTestDatabase({
        TEST_DATABASE_URL:
          "postgres://tester:dummy@localhost:5433/sero_staging_fresh_verify",
      });

      assert.equal(db.dbName, "sero_staging_fresh_verify");
      assert.equal(db.host, "localhost");
    });

    it("menolak TEST_DATABASE_URL yang tidak disetel", () => {
      assert.throws(
        () => resolveTestDatabase({}),
        /TEST_DATABASE_URL tidak disetel/,
      );
    });

    it("menolak URL dengan scheme selain PostgreSQL", () => {
      assert.throws(
        () =>
          resolveTestDatabase({
            TEST_DATABASE_URL: "file://tmp/test.db",
          }),
        /harus menggunakan PostgreSQL/,
      );
    });

    it("menolak URL yang tidak valid", () => {
      assert.throws(
        () =>
          resolveTestDatabase({
            TEST_DATABASE_URL: "bukan-url",
          }),
        /bukan URL yang valid/,
      );
    });

    it("menolak database staging", () => {
      assert.throws(
        () =>
          resolveTestDatabase({
            TEST_DATABASE_URL:
              "postgresql://tester:dummy@127.0.0.1:5433/sero_staging",
          }),
        /Database tidak diizinkan/,
      );
    });

    it("menolak host eksternal", () => {
      assert.throws(
        () =>
          resolveTestDatabase({
            TEST_DATABASE_URL:
              "postgresql://tester:dummy@server.example:5433/sero_staging_fresh_verify",
          }),
        /Host tidak diizinkan/,
      );
    });

    it("menolak port selain port pengujian lokal", () => {
      assert.throws(
        () =>
          resolveTestDatabase({
            TEST_DATABASE_URL:
              "postgresql://tester:dummy@localhost:5432/sero_staging_fresh_verify",
          }),
        /Port tidak diizinkan/,
      );
    });
  });

  describe("parseRaceIterations", () => {
    it("mengembalikan 1 jika PG_RACE_ITERATIONS tidak disetel", () => {
      assert.equal(parseRaceIterations({}), 1);
    });

    it("menerima nilai iterasi yang valid", () => {
      assert.equal(
        parseRaceIterations({ PG_RACE_ITERATIONS: "5" }),
        5,
      );
    });

    it("menerima batas minimum dan maksimum", () => {
      assert.equal(
        parseRaceIterations({ PG_RACE_ITERATIONS: "1" }),
        1,
      );
      assert.equal(
        parseRaceIterations({ PG_RACE_ITERATIONS: "100" }),
        100,
      );
    });

    it("menolak nilai kurang dari 1", () => {
      assert.throws(
        () => parseRaceIterations({ PG_RACE_ITERATIONS: "0" }),
        /PG_RACE_ITERATIONS/,
      );
    });

    it("menolak nilai lebih dari 100", () => {
      assert.throws(
        () => parseRaceIterations({ PG_RACE_ITERATIONS: "101" }),
        /PG_RACE_ITERATIONS/,
      );
    });

    it("menolak input yang bukan angka bulat", () => {
      for (const value of ["abc", "3abc", "1.5", "-1"]) {
        assert.throws(
          () => parseRaceIterations({ PG_RACE_ITERATIONS: value }),
          /PG_RACE_ITERATIONS/,
        );
      }
    });
  });

  describe("summarizeTap", () => {
    it("menghitung pass, fail, skip, dan TODO dari format TAP", () => {
      const output = [
        "TAP version 13",
        "1..5",
        "ok 1 - pass pertama",
        "ok 2 - pass kedua",
        "ok 3 - test dilewati # SKIP belum siap",
        "ok 4 - test TODO # TODO implementasi",
        "not ok 5 - test gagal",
      ].join("\n");

      assert.deepEqual(summarizeTap(output), {
        pass: 2,
        fail: 1,
        skip: 1,
        todo: 1,
        total: 5,
      });
    });

    it("mengembalikan nol untuk output tanpa test", () => {
      assert.deepEqual(summarizeTap("TAP version 13\n1..0\n"), {
        pass: 0,
        fail: 0,
        skip: 0,
        todo: 0,
        total: 0,
      });
    });
  });

  describe("assertPgRunSucceeded", () => {
    it("menolak proses dengan exit code bukan nol", () => {
      assert.match(
        assertPgRunSucceeded(
          { pass: 1, fail: 0, skip: 0, todo: 0 },
          1,
        ),
        /exit code 1/,
      );
    });

    it("menolak hasil yang memiliki test skip", () => {
      assert.match(
        assertPgRunSucceeded(
          { pass: 2, fail: 0, skip: 1, todo: 0 },
          0,
        ),
        /dilewati/,
      );
    });

    it("menolak hasil yang memiliki TODO", () => {
      assert.match(
        assertPgRunSucceeded(
          { pass: 2, fail: 0, skip: 0, todo: 1 },
          0,
        ),
        /TODO/,
      );
    });

    it("menolak hasil yang memiliki test gagal", () => {
      assert.match(
        assertPgRunSucceeded(
          { pass: 2, fail: 1, skip: 0, todo: 0 },
          0,
        ),
        /Test gagal/,
      );
    });

    it("menolak jika tidak ada test yang berhasil dijalankan", () => {
      assert.match(
        assertPgRunSucceeded(
          { pass: 0, fail: 0, skip: 0, todo: 0 },
          0,
        ),
        /Tidak ada test/,
      );
    });

    it("menerima hasil jika semua test lulus", () => {
      assert.equal(
        assertPgRunSucceeded(
          { pass: 5, fail: 0, skip: 0, todo: 0 },
          0,
        ),
        null,
      );
    });
  });
});
