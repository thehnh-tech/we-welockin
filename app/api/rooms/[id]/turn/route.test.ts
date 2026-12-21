import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowTurn, listPeers } from "@/lib/store";
import { signPeerToken } from "@/lib/verify/peerToken";
import { POST } from "./route";

vi.mock("@/lib/store", () => ({ allowTurn: vi.fn(), listPeers: vi.fn() }));

const id = "abcdef";
const peerId = "peer-123";
const peerToken = signPeerToken(id, peerId);
const provider = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", provider.mockReset());
  vi.stubEnv("CLOUDFLARE_TURN_KEY_ID", "test-key");
  vi.stubEnv("CLOUDFLARE_TURN_API_TOKEN", "test-token");
  vi.mocked(allowTurn).mockResolvedValue(true);
  vi.mocked(listPeers).mockResolvedValue([{
    peerId, username: "test", lastSeen: 1, joinedAt: 1,
    status: { muted: true, deep: false, away: false, tint: "" },
  }]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

async function request(token = peerToken, roomId = id, origin = "https://example.org") {
  const req = new NextRequest(`https://example.org/api/rooms/${roomId}/turn`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "example.org", origin },
    body: JSON.stringify({ peerId, peerToken: token }),
  });
  const res = await POST(req, { params: Promise.resolve({ id: roomId }) });
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return res;
}

describe("TURN credentials endpoint", () => {
  it("returns only the ephemeral credentials to a live seated member", async () => {
    const server = {
      urls: ["turns:turn.cloudflare.com:443?transport=tcp"],
      username: "temporary", credential: "temporary-password",
    };
    provider.mockResolvedValueOnce(Response.json({ iceServers: server, extra: "test-token" }));
    const res = await request();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ iceServers: [server] });
    expect(allowTurn).toHaveBeenCalledExactlyOnceWith(id, peerId);
    expect(listPeers).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("returns 404 when disabled", async () => {
    vi.stubEnv("CLOUDFLARE_TURN_KEY_ID", undefined);
    expect((await request()).status).toBe(404);
    expect(provider).not.toHaveBeenCalled();
  });

  it("requires a valid room, origin, seat proof and current membership", async () => {
    expect((await request(peerToken, "abc:def")).status).toBe(400);
    expect((await request(peerToken, id, "https://other.org")).status).toBe(403);
    expect((await request(signPeerToken("other", peerId))).status).toBe(403);
    vi.mocked(listPeers).mockResolvedValueOnce([]);
    expect((await request()).status).toBe(409);
    expect(provider).not.toHaveBeenCalled();
  });

  it("honors the separate per-seat rate limit", async () => {
    vi.mocked(allowTurn).mockResolvedValueOnce(false);
    const res = await request();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(provider).not.toHaveBeenCalled();
  });

  it("keeps upstream errors, invalid results and store failures private", async () => {
    provider.mockResolvedValueOnce(new Response("private details", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ iceServers: [] }));
    vi.mocked(listPeers).mockRejectedValueOnce(new Error("private details"));
    for (let i = 0; i < 3; i++) {
      const res = await request();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "turn_unavailable" });
    }
  });
});
