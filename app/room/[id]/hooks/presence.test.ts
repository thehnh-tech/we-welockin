import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANNOUNCE_TIMEOUT_MS } from "@/lib/constants";
import { startPresence } from "./presence";

const request = vi.fn<typeof fetch>();
const seated = () => Response.json({ peerToken: "proof", peers: [{ peerId: "a" }] });
function join() {
  const status = { muted: false, away: false, deep: false, tint: "" };
  const handlers = {
    onRoster: vi.fn(), onWarning: vi.fn(), onRefused: vi.fn(), onTaken: vi.fn(),
  };
  const session = startPresence({
    roomId: "room", peerId: "a", username: "Alice", status: () => status, ...handlers,
  });
  return { ...session, ...handlers, status };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request.mockReset().mockImplementation(async () => seated()));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("room heartbeats", () => {
  it("coalesces status changes during admission and sends the latest status with its proof", async () => {
    const s = join();
    s.refresh();
    s.status.muted = true;
    s.refresh();
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toMatchObject({
      peerToken: "proof", status: { muted: true },
    });
    // One follow-up, two burst beats, then one every ten seconds.
    await vi.advanceTimersByTimeAsync(27_000);
    expect(request).toHaveBeenCalledTimes(6);
    s.dispose();
    s.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(7);
    expect(request).toHaveBeenLastCalledWith("/api/rooms/room/peers", expect.objectContaining({
      keepalive: true, method: "DELETE",
      body: JSON.stringify({ peerId: "a", peerToken: "proof" }),
    }));
  });

  it("releases late admissions without seating a retired identity", async () => {
    const s = join();
    s.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.onRoster).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE"]);
  });

  it("releases a seat again when a heartbeat wins the race against leaving", async () => {
    const s = join();
    await vi.advanceTimersByTimeAsync(0);
    s.refresh();
    s.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.onRoster).toHaveBeenCalledOnce();
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual([
      "POST", "POST", "DELETE", "DELETE",
    ]);
  });

  it("honors Retry-After even when several updates are requested", async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
    const s = join();
    s.refresh();
    await vi.advanceTimersByTimeAsync(10_000);
    s.refresh();
    await vi.advanceTimersByTimeAsync(49_999);
    expect(request).toHaveBeenCalledOnce();
    expect(s.onWarning).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(501);
    expect(s.onRoster).toHaveBeenCalledOnce();
  });

  it("recovers from a stalled POST and server outage without a second timer", async () => {
    request.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
    })).mockResolvedValueOnce(new Response("service unavailable", { status: 503 }));
    const s = join();
    await vi.advanceTimersByTimeAsync(ANNOUNCE_TIMEOUT_MS);
    expect(s.onWarning).toHaveBeenCalledWith(expect.stringContaining("too long"));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(s.onWarning).toHaveBeenCalledWith(expect.stringContaining("confirm"));
    expect(s.onRoster).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_500);
    expect(s.onRoster).toHaveBeenCalledOnce();
  });

  it.each([
    [403, "verification_required", "verification"],
    [403, "cross_site", "invalid"],
    [404, "room_not_found", "ended"],
    [409, "room_full", "full"],
    [409, "peer_taken", "taken"],
  ] as const)("stops on %s %s and reports %s", async (status, error, reason) => {
    request.mockResolvedValueOnce(Response.json({ error }, { status }));
    const s = join();
    await vi.advanceTimersByTimeAsync(60_000);
    s.refresh();
    expect(request).toHaveBeenCalledOnce();
    expect(s.onRoster).not.toHaveBeenCalled();
    if (reason === "taken") expect(s.onTaken).toHaveBeenCalledOnce();
    else expect(s.onRefused).toHaveBeenCalledWith(reason);
  });
});
