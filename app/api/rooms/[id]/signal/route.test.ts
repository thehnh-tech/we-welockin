import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { allowHeartbeat, allowSignal, announce, createRoom, removePeer } from "@/lib/store";
import { memoryBackend } from "@/lib/store/memory";
import { signPeerToken } from "@/lib/verify/peerToken";
import { POST } from "./route";

// Always run against a local room, even in an environment with real secrets.
vi.mock("@/lib/env", () => ({ isRedisConfigured: () => false }));
vi.mock("@/lib/db/mongo", () => ({ isMongoConfigured: () => false }));

let roomId: string;
const alice = "alice-1";
const bob = "bob_2";
const offer = { type: "offer", id: randomUUID(), sdp: "v=0\r\ns=offer\r\n" };

beforeEach(async () => {
  roomId = randomUUID().slice(0, 12);
  await createRoom({
    id: roomId, name: "Study", subject: "", durationSec: 1500,
    startedAt: Date.now(), visibility: "private", institution: "",
  });
  for (const peerId of [alice, bob]) {
    await announce({ roomId, peerId, username: peerId });
  }
});

async function send(peerId: string, to: string, data: object = {}, origin = "https://example.org") {
  const req = new NextRequest(`https://example.org/api/rooms/${roomId}/signal`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "example.org", origin },
    body: JSON.stringify({
      peerId, peerToken: signPeerToken(roomId, peerId), to, type: "poll", id: offer.id, ...data,
    }),
  });
  const response = await POST(req, { params: Promise.resolve({ id: roomId }) });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response;
}

describe("room signaling", () => {
  it("exchanges offers and answers for the requested attempt only", async () => {
    expect(await (await send(alice, bob, offer)).json()).toEqual({ ok: true });
    expect(await (await send(alice, bob)).json()).toEqual({ signal: null });
    expect(await (await send(bob, alice)).json()).toEqual({ signal: offer });
    const answer = { ...offer, type: "answer", sdp: "v=0\r\ns=answer\r\n" };
    expect((await send(bob, alice, answer)).status).toBe(200);
    expect(await (await send(alice, bob)).json()).toEqual({ signal: answer });
    expect(await (await send(bob, alice)).json()).toEqual({ signal: offer });
    const next = { ...offer, id: randomUUID(), sdp: "v=0\r\ns=retry\r\n" };
    const poll = { id: next.id };
    expect(await (await send(bob, alice, poll)).json()).toEqual({ signal: null });
    expect((await send(alice, bob, next)).status).toBe(200);
    // The previous attempt's POST finishes late on another instance.
    expect((await send(alice, bob, offer)).status).toBe(200);
    expect(await (await send(bob, alice, poll)).json()).toEqual({ signal: next });
    expect(await (await send(alice, bob, poll)).json()).toEqual({ signal: null });
  });

  it("rejects polls without a valid attempt id", async () => {
    const wrongVersion = "afc8cdbd-666d-5e0b-921a-fce3bafb885e";
    for (const id of [undefined, null, 1, "stale", wrongVersion]) {
      expect((await send(bob, alice, { id })).status).toBe(400);
    }
  });

  it("checks the site, the seat's proof and both live memberships", async () => {
    expect((await send(alice, bob, offer, "https://other.org")).status).toBe(403);
    expect((await send(bob, alice, { peerToken: signPeerToken(roomId, alice) })).status).toBe(403);
    await removePeer(roomId, bob);
    expect((await send(alice, bob, offer)).status).toBe(409);
    expect((await send(bob, alice)).status).toBe(409);
  });

  it("rejects self calls, invalid identifiers and malformed or oversized writes", async () => {
    expect((await send(alice, alice, offer)).status).toBe(400);
    expect((await send(alice, "abc:def")).status).toBe(400);
    expect((await send("x".repeat(65), bob)).status).toBe(400);
    expect((await send(alice, bob, { ...offer, id: "stale" })).status).toBe(400);
    expect((await send(alice, bob, { ...offer, type: "answer", sdp: "" })).status).toBe(400);
    expect((await send(alice, bob, { ...offer, sdp: "é".repeat(32768) })).status).toBe(413);
    expect(await (await send(bob, alice)).json()).toEqual({ signal: null });
  });

  it("never includes the signal or token in a backend error or log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = signPeerToken(roomId, alice);
    const read = vi.spyOn(memoryBackend, "listPeers")
      .mockRejectedValueOnce(new Error(offer.sdp + token));
    try {
      const res = await send(alice, bob, offer);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "room_service_unavailable" });
      expect(log).toHaveBeenCalledExactlyOnceWith("[rooms] signaling unavailable", { backend: "memory" });
    } finally {
      read.mockRestore();
      log.mockRestore();
    }
  });

  it("limits a negotiating seat independently of heartbeats and its partner", async () => {
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    try {
      // Re-announce at the test clock so both seats remain live for this window.
      for (const peerId of [alice, bob]) await announce({ roomId, peerId, username: peerId });
      for (let i = 0; i < 180; i++) {
        expect(await allowSignal(roomId, alice)).toBe(true);
      }
      expect((await send(alice, bob)).status).toBe(429);
      expect(await allowHeartbeat("test", roomId, alice)).toBe(true);
      expect((await send(bob, alice)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
