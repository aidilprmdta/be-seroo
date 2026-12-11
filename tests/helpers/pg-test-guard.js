// pg-test-guard.js
// Guard PostgreSQL integration tests.
// Hanya mengizinkan database pengujian lokal.

const ALLOWED_TEST_DB = "sero_staging_fresh_verify";
const ALLOWED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);
const ALLOWED_PORT = 5433;

export function resolveTestDatabase(env) {
  const raw = env.TEST_DATABASE_URL;

  if (!raw) {
    throw new Error("TEST_DATABASE_URL tidak disetel.");
  }

  let url;

  try {
    url = new URL(raw);
  } catch {
    throw new Error("TEST_DATABASE_URL bukan URL yang valid.");
  }

  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("TEST_DATABASE_URL harus menggunakan PostgreSQL.");
  }

  const dbName = decodeURIComponent(
    url.pathname.replace(/^\/+/, "")
  );
  const host = url.hostname.toLowerCase();
  const port = Number(url.port || 5432);

  if (!ALLOWED_HOSTS.has(host)) {
    throw new Error(`Host tidak diizinkan: ${host}. Gunakan PostgreSQL lokal.`);
  }

  if (port !== ALLOWED_PORT) {
    throw new Error(`Port tidak diizinkan: ${port}. Gunakan port ${ALLOWED_PORT}.`);
  }

  if (dbName !== ALLOWED_TEST_DB) {
    throw new Error(
      `Database tidak diizinkan: ${dbName}. Target harus ${ALLOWED_TEST_DB}.`
    );
  }

  return {
    dbName,
    host,
    port,
    user: url.username,
  };
}

export function parseRaceIterations(env) {
  const raw = env.PG_RACE_ITERATIONS;

  if (raw === undefined || raw === "") {
    return 1;
  }

  if (!/^\d+$/.test(raw)) {
    throw new Error(`PG_RACE_ITERATIONS harus angka bulat 1-100, mendapat "${raw}".`);
  }

  const parsed = Number(raw);

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error(`PG_RACE_ITERATIONS harus angka bulat 1-100, mendapat "${raw}".`);
  }

  return parsed;
}

export function summarizeTap(output) {
  const lines = output.split(/\r?\n/);

  let pass = 0;
  let fail = 0;
  let skip = 0;
  let todo = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]
      .trim()
      .match(/^(ok|not ok)\s+\d+\b(.*)$/i);

    if (!match) continue;

    const status = match[1].toLowerCase();
    const annotation = match[2];

    // Baca metadata TAP untuk membedakan test dan suite.
    let type = null;

    for (let j = i + 1; j < lines.length; j++) {
      const metadataLine = lines[j].trim();

      if (metadataLine === "...") break;

      const typeMatch = metadataLine.match(
        /^type:\s*['"]?(test|suite)['"]?\s*$/i
      );

      if (typeMatch) {
        type = typeMatch[1].toLowerCase();
        break;
      }

      if (/^(ok|not ok)\s+\d+\b/i.test(metadataLine)) break;
    }

    // Jangan menghitung suite sebagai test individual.
    if (type === "suite") continue;

    if (/#\s*SKIP\b/i.test(annotation)) {
      skip++;
    } else if (/#\s*TODO\b/i.test(annotation)) {
      todo++;
    } else if (status === "ok") {
      pass++;
    } else {
      fail++;
    }
  }

  return {
    pass,
    fail,
    skip,
    todo,
    total: pass + fail + skip + todo,
  };
}

export function assertPgRunSucceeded(summary, code) {
  if (code !== 0) {
    return `Proses test PostgreSQL gagal dengan exit code ${code}.`;
  }

  if (summary.skip > 0) {
    return `Test dilewati (${summary.skip}). Semua test wajib dijalankan.`;
  }

  if (summary.todo > 0) {
    return `Masih ada test TODO (${summary.todo}).`;
  }

  if (summary.fail > 0) {
    return `Test gagal: ${summary.fail} gagal, ${summary.pass} berhasil.`;
  }

  if (summary.pass === 0) {
    return "Tidak ada test yang berhasil dijalankan.";
  }

  return null;
}
