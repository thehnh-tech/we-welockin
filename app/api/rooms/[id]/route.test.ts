import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announce, getRoom, removePeer } from "@/lib/store";
import { signPeerToken } from "@/lib/verify/peerToken";
import { GET } from "./route";
import { DELETE, POST } from "./peers/route";

vi.mock("@/lib/store", () => ({
  activeBackendName: () => "redis",
  allowMutation: async () => true,
  allowJoin: async () => true,
  allowHeartbeat: async () => true,
  allowRead: async () => true,
  getRoom: vi.fn(),
  announce: vi.fn(),
  removePeer: vi.fn(),
}));

const roomId = "r1code";
const peerId = "peer-one";
const peerToken = signPeerToken(roomId, peerId);
const context = { params: Promise.resolve({ id: roomId }) };
const roomUrl = `https://example.org/api/rooms/${roomId}`;
const peersUrl = `${roomUrl}/peers`;

function jsonRequest(method: "POST" | "DELETE", body: object, origin = "https://example.org") {
  return new NextRequest(peersUrl, {
    method,
    headers: { "Content-Type": "application/json", host: "example.org", origin },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("leaving a room", () => {
  it("accepts a signed JSON request and never echoes its proof", async () => {
    const response = await DELETE(jsonRequest("DELETE", { peerId, peerToken }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(removePeer).toHaveBeenCalledExactlyOnceWith(roomId, peerId);
  });

  it("accepts the previous bodyless format from tabs open during rollout", async () => {
    const url = `${peersUrl}?peerId=${peerId}&token=${peerToken}`;
    const response = await DELETE(new NextRequest(url, { method: "DELETE" }), context);
    expect(response.status).toBe(200);
    expect(removePeer).toHaveBeenCalledExactlyOnceWith(roomId, peerId);
  });

  it("rejects requests from other sites and proofs for other peers", async () => {
    const crossSite = jsonRequest("DELETE", { peerId, peerToken }, "https://other.org");
    const otherPeer = jsonRequest("DELETE", { peerId: "another", peerToken });
    expect((await DELETE(crossSite, context)).status).toBe(403);
    expect((await DELETE(otherPeer, context)).status).toBe(403);
    expect(removePeer).not.toHaveBeenCalled();
  });
});

describe("room presence", () => {
  it("forwards camera and mic state on a first join and keeps the proof out of caches", async () => {
    const room = {
      id: roomId, name: "Math", subject: "", durationSec: 1500, startedAt: 1,
      visibility: "private" as const, institution: "",
    };
    vi.mocked(announce).mockResolvedValueOnce({ room, peers: [], joined: true });
    const status = { muted: false, camOff: true };
    const response = await POST(jsonRequest("POST", { peerId, peerToken: null, status }), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await response.json()).peerToken).toEqual(peerToken);
    expect(announce).toHaveBeenCalledWith(
      expect.objectContaining({ status }),
      { callerVerified: false, peerTokenValid: false }
    );
  });

  it("distinguishes absent rooms from temporary service failures", async () => {
    vi.mocked(getRoom).mockResolvedValue(null);
    vi.mocked(announce).mockResolvedValue(null);
    expect((await GET(new NextRequest(roomUrl), context)).status).toBe(404);
    expect((await POST(jsonRequest("POST", { peerId }), context)).status).toBe(404);
  });

  it("returns a retry delay and keeps sensitive details out of errors and logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error(`driver error: ${peerToken}`);
    vi.mocked(getRoom).mockRejectedValue(error);
    vi.mocked(announce).mockRejectedValue(error);
    vi.mocked(removePeer).mockRejectedValue(error);

    const responses = await Promise.all([
      GET(new NextRequest(roomUrl), context),
      POST(jsonRequest("POST", { peerId, peerToken }), context),
      DELETE(jsonRequest("DELETE", { peerId, peerToken }), context),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("2");
      expect(await res.json()).toEqual({ error: "room_service_unavailable" });
    }
    expect(log).toHaveBeenCalledTimes(3);
    for (const privateValue of [roomId, peerId, peerToken]) {
      expect(JSON.stringify(log.mock.calls)).not.toContain(privateValue);
    }
  });
});
