import { beforeEach, expect, it, vi } from "vitest";
import { supabaseQueryStub } from "./supabase-query-stub";

const mocks = vi.hoisted(() => ({
  redis: new Map<string, unknown>(),
  players: [] as Array<{
    id: string;
    github_login: string;
    is_sponsor: boolean;
  }>,
  request: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@/lib/github-request", () => ({ githubRequest: mocks.request }));
vi.mock("@/lib/github-app", () => ({
  resolveServerGitHubToken: async () => undefined,
}));
vi.mock("@/lib/crypto", () => ({ decryptToken: vi.fn() }));
vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (name: string) =>
      supabaseQueryStub({
        data: name === "users" ? mocks.players : [],
        error: null,
      }),
  },
}));
vi.mock("next/cache", () => ({
  unstable_cache: (fn: unknown) => fn,
  revalidateTag: vi.fn(),
}));
vi.mock("@/lib/metrics-cache", () => ({
  cacheGet: async () => null,
  cacheGetMany: async (keys: string[]) => keys.map(() => null),
  cacheSet: async () => {},
  cacheDelete: async () => {},
  invalidateLeaderboardCache: async () => {},
  getRedisClient: () => ({
    get: async (key: string) => mocks.redis.get(key) ?? null,
    set: mocks.save,
    multi: () => {
      let write: [string, unknown];
      let remove: string;
      const transaction = {
        set: (key: string, value: unknown) => {
          write = [key, value];
          return transaction;
        },
        del: (key: string) => {
          remove = key;
          return transaction;
        },
        exec: async () => {
          mocks.redis.set(...write);
          mocks.redis.delete(remove);
        },
      };
      return transaction;
    },
  }),
}));

import {
  buildLeaderboard,
  getLeaderboardCacheKey,
  refreshLeaderboardBatch,
} from "@/lib/leaderboard";

const board = getLeaderboardCacheKey("week");
const checkpoint = "leaderboard-refresh-checkpoint:v1:week";
const previousBoard = { marker: "last complete board" };

beforeEach(() => {
  mocks.redis.clear();
  mocks.redis.set(board, previousBoard);
  mocks.players = Array.from({ length: 42 }, (_, i) => ({
    id: String(i),
    github_login: `player-${i}`,
    is_sponsor: false,
  }));
  mocks.request.mockImplementation(async (raw: string) => {
    const query = new URL(raw).searchParams.get("q") ?? "";
    const count = Number(query.match(/player-(\d+)/)?.[1] ?? "0");
    return Response.json({ total_count: count });
  });
  mocks.save
    .mockReset()
    .mockImplementation(async (key: string, value: unknown) => {
      mocks.redis.set(key, value);
    });
});

it("keeps the last board until a complete rebuild can publish identical rankings", async () => {
  expect(await refreshLeaderboardBatch("week")).toBe(false);
  expect(mocks.redis.get(board)).toBe(previousBoard);
  expect(await refreshLeaderboardBatch("week")).toBe(true);
  const full = await buildLeaderboard({ period: "week" });
  expect(mocks.redis.get(board)).toMatchObject({ leaders: full.leaders });
  expect(mocks.redis.has(checkpoint)).toBe(false);
});

it("restarts cleanly after an interrupted checkpoint write and excludes a departing player", async () => {
  mocks.save.mockRejectedValueOnce(new Error("checkpoint write interrupted"));
  await expect(refreshLeaderboardBatch("week")).rejects.toThrow("interrupted");
  expect(mocks.redis.get(board)).toBe(previousBoard);
  expect(mocks.redis.has(checkpoint)).toBe(false);
  expect(await refreshLeaderboardBatch("week")).toBe(false);

  mocks.players = mocks.players.filter((player) => player.id !== "0");
  expect(await refreshLeaderboardBatch("week")).toBe(true);
  const full = await buildLeaderboard({ period: "week" });
  expect(mocks.redis.get(board)).toMatchObject({ leaders: full.leaders });
  expect(full.leaders.commits).toHaveLength(41);
});

it("returns within the request budget when GitHub stalls mid-batch", async () => {
  vi.useFakeTimers();
  const onAbort = vi.fn();
  const normal = mocks.request.getMockImplementation()!;
  mocks.request.mockImplementation((url: string, init: RequestInit) => {
    if (!url.includes("player-1") || !init.signal) return normal(url);
    const { signal } = init;
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          onAbort();
          reject(signal.reason);
        },
        { once: true }
      );
    });
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = refreshLeaderboardBatch("week");
    await vi.advanceTimersByTimeAsync(19_000);
    await expect(result).resolves.toBe(false);
    expect(onAbort).toHaveBeenCalled();
    expect(mocks.redis.get(board)).toBe(previousBoard);
    expect(mocks.redis.has(checkpoint)).toBe(true);
  } finally {
    log.mockRestore();
    vi.useRealTimers();
  }
});
