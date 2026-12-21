import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db/mongo";
import { getRedisEnv } from "@/lib/env";
import { startUpstashMock, type UpstashMock } from "./__fixtures__/upstash-mock";
import { activeBackendName } from "./index";
import { getSignal, putSignal, type Signal } from "./signals";

vi.mock("./index", () => ({ activeBackendName: vi.fn() }));
vi.mock("@/lib/db/mongo", () => ({ getDb: vi.fn() }));
vi.mock("@/lib/env", () => ({ getRedisEnv: vi.fn() }));

let mongo: MongoMemoryServer;
let client: MongoClient;
let redis: UpstashMock;

afterEach(() => vi.useRealTimers());

afterAll(async () => {
  await client?.close();
  await mongo?.stop();
  await redis?.close();
});

describe.each(["memory", "mongo", "redis"] as const)("%s signals", (backend) => {
  beforeAll(async () => {
    if (backend === "mongo") {
      mongo = await MongoMemoryServer.create();
      client = await new MongoClient(mongo.getUri()).connect();
      vi.mocked(getDb).mockResolvedValue(client.db("test_signals"));
    } else if (backend === "redis") {
      redis = await startUpstashMock();
      vi.mocked(getRedisEnv).mockReturnValue(redis);
    }
  }, 120_000);

  it("isolates room, direction, seat and attempt with separate expiry", async () => {
    vi.mocked(activeBackendName).mockReturnValue(backend);
    const from = { peerId: "a", joinedAt: 10 };
    const to = { peerId: "b", joinedAt: 20 };
    const offer: Signal = { type: "offer", id: randomUUID(), sdp: "v=0\r\n" };
    await putSignal("room", from, to, offer);
    expect(await getSignal("room", from, to, offer.id)).toEqual(offer);
    expect(await getSignal("other", from, to, offer.id)).toBeNull();
    expect(await getSignal("room", to, from, offer.id)).toBeNull();
    expect(await getSignal("room", from, { ...to, joinedAt: 30 }, offer.id)).toBeNull();

    const now = Date.now();
    const next = { ...offer, id: randomUUID() };
    expect(await getSignal("room", from, to, next.id)).toBeNull();
    await putSignal("room", from, to, next);
    await putSignal("room", from, to, offer);
    expect(await getSignal("room", from, to, next.id)).toEqual(next);
    vi.setSystemTime(now + 30_000);
    await putSignal("room", from, to, next);
    vi.setSystemTime(now + 65_000);
    expect(await getSignal("room", from, to, offer.id)).toBeNull();
    expect(await getSignal("room", from, to, next.id)).toEqual(next);
    vi.setSystemTime(now + 91_000);
    expect(await getSignal("room", from, to, next.id)).toBeNull();
    if (backend === "mongo") {
      const collection = (await getDb()).collection("room_signals");
      expect(await collection.countDocuments()).toBe(2); // retries reuse their slot
      expect(await collection.indexes()).toContainEqual(expect.objectContaining({
        key: { expiresAt: 1 }, expireAfterSeconds: 0,
      }));
    }
  });
});
