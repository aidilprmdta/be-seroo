import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";

const ACCESS_TOKEN_SECRET = "test-access-secret-at-least-32-characters";
const NOW = new Date("2026-12-09T10:00:00.000Z");
const RETENTION_MS = 15 * 60 * 1000;

function createFixture({ role = "MANAGER", backgroundedMinutesAgo = 0 } = {}) {
  const state = {
    revocations: [],
    refreshRevocations: [],
    statusUpdates: [],
  };

  const session = {
    id: "session-1",
    userId: "user-1",
    revokedAt: null,
    expiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
    lastSeenAt: new Date(NOW.getTime() - 30 * 1000),
    createdAt: NOW,
    backgroundedAt:
      backgroundedMinutesAgo > 0
        ? new Date(NOW.getTime() - backgroundedMinutesAgo * 60 * 1000)
        : null,
    user: {
      id: "user-1",
      isActive: true,
      mustChangePassword: false,
      memberships: [{ role }],
    },
  };

  const prisma = {
    authSession: {
      async findUnique() {
        return { ...session, backgroundedAt: session.backgroundedAt };
      },
      async updateMany({ where, data }) {
        if (data.revokedAt) {
          state.revocations.push({ where, data });
          return { count: 1 };
        }
        state.statusUpdates.push({ where, data });
        Object.assign(session, data);
        return { count: 1 };
      },
    },
    refreshToken: {
      async updateMany({ where, data }) {
        state.refreshRevocations.push({ where, data });
        return { count: 1 };
      },
    },
  };

  const app = createApp({
    prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    authOptions: { now: () => NOW },
  });
  const accessToken = createAccessToken({
    userId: "user-1",
    sessionId: "session-1",
    secret: ACCESS_TOKEN_SECRET,
    now: NOW,
  });

  return { app, accessToken, state, session };
}

test("Sesi Manager yang ditinggalkan lebih dari 15 menit dicabut (401 SESSION_ABANDONED)", async () => {
  const { app, accessToken, state } = createFixture({
    backgroundedMinutesAgo: Math.ceil(RETENTION_MS / 60000) + 1,
  });

  const res = await app.request("/api/v1/auth/session-status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ state: "FOREGROUND" }),
  });

  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.code, "SESSION_ABANDONED");
  assert.equal(state.revocations.length, 1);
  assert.equal(state.refreshRevocations.length, 1);
});

test("Sesi Manager yang ditinggalkan >15 menit juga dicabut di endpoint biasa (bukan hanya session-status)", async () => {
  const { app, accessToken, state } = createFixture({
    backgroundedMinutesAgo: Math.ceil(RETENTION_MS / 60000) + 1,
  });

  const res = await app.request("/api/v1/auth/me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.code, "SESSION_ABANDONED");
  assert.equal(state.revocations.length, 1);
  assert.equal(state.refreshRevocations.length, 1);
});

test("FOREGROUND tidak dapat memulihkan sesi yang sudah melewati batas abandonment", async () => {
  const { app, accessToken, state } = createFixture({
    backgroundedMinutesAgo: Math.ceil(RETENTION_MS / 60000) + 1,
  });

  // Middleware berjalan sebelum handler: FOREGROUND tidak pernah sampai ke route.
  const foreground = await app.request("/api/v1/auth/session-status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ state: "FOREGROUND" }),
  });

  assert.equal(foreground.status, 401);
  assert.equal((await foreground.json()).error.code, "SESSION_ABANDONED");
  // Tidak ada penulisan backgroundedAt karena request ditolak di middleware.
  assert.equal(
    state.statusUpdates.some((entry) => "backgroundedAt" in entry.data),
    false,
  );
  assert.equal(state.revocations.length, 1);
});

test("Sesi Manager yang ditinggalkan kurang dari 15 menit masih berlaku", async () => {
  const { app, accessToken, state } = createFixture({
    backgroundedMinutesAgo: 10,
  });

  const res = await app.request("/api/v1/auth/session-status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ state: "FOREGROUND" }),
  });

  assert.equal(res.status, 200);
  assert.equal(state.revocations.length, 0);
  const backgroundUpdate = state.statusUpdates.find(
    (entry) => "backgroundedAt" in entry.data,
  );
  assert.equal(backgroundUpdate.data.backgroundedAt, null);
});

test("Retensi app-abandon tidak berlaku untuk Crew", async () => {
  const { app, accessToken, state } = createFixture({
    role: "CREW",
    backgroundedMinutesAgo: Math.ceil(RETENTION_MS / 60000) + 30,
  });

  const res = await app.request("/api/v1/auth/session-status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ state: "BACKGROUND" }),
  });

  assert.equal(res.status, 200);
  assert.equal(state.revocations.length, 0);
  const backgroundUpdate = state.statusUpdates.find(
    (entry) => "backgroundedAt" in entry.data,
  );
  assert.ok(backgroundUpdate.data.backgroundedAt);
});

test("state selain BACKGROUND/FOREGROUND ditolak 400", async () => {
  const { app, accessToken } = createFixture();

  const res = await app.request("/api/v1/auth/session-status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ state: "TERMINATED" }),
  });

  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "VALIDATION_ERROR");
});
