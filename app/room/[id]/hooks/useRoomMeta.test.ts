// @vitest-environment jsdom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANNOUNCE_TIMEOUT_MS } from "@/lib/constants";
import { useRoomMeta, type RoomMeta } from "./useRoomMeta";

const room: RoomMeta = {
  name: "Math",
  subject: "",
  durationSec: 1500,
  startedAt: 1,
  visibility: "private",
  institution: "",
};
const fetchRoom = vi.fn<typeof fetch>();
let root: Root;
let current: ReturnType<typeof useRoomMeta>;

function Probe({ id }: { id: string }) {
  const value = useRoomMeta(id);
  useEffect(() => { current = value; }, [value]);
  return null;
}

async function render(id = "room") {
  await act(async () => root.render(createElement(Probe, { id })));
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchRoom.mockReset());
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("loading a room", () => {
  it("respects the server's retry delay and recovers without refreshing", async () => {
    fetchRoom
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "2" } }))
      .mockResolvedValueOnce(Response.json({ room }));
    await render();
    await advance(1_999);
    expect(fetchRoom).toHaveBeenCalledTimes(1);
    expect(current.roomError).toBeNull();
    await advance(1);
    expect(current.room).toEqual(room);
  });

  it("aborts a hung request, bounds retries and supports manual retry", async () => {
    fetchRoom
      .mockImplementationOnce((_, options) => new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
      }))
      .mockRejectedValue(new TypeError("offline"));
    await render();
    await advance(ANNOUNCE_TIMEOUT_MS + 30_000);
    expect(fetchRoom).toHaveBeenCalledTimes(3);
    expect(current.roomError).toMatch(/connection/);
    fetchRoom.mockResolvedValueOnce(Response.json({ room }));
    await act(async () => current.retryRoom());
    expect(current.room).toEqual(room);
    expect(current.roomError).toBeNull();
  });

  it("keeps malformed responses out of the mesh", async () => {
    fetchRoom.mockImplementation(async () => Response.json({ room: { name: "Partial" } }));
    await render();
    await advance(30_000);
    expect(current.room).toBeNull();
    expect(current.roomError).toMatch(/unavailable/);
  });

  it.each([[404, /ended/], [429, /Too many/]] as const)(
    "does not auto-retry a %i response",
    async (status, message) => {
      fetchRoom.mockResolvedValueOnce(new Response(null, { status }));
      await render();
      await advance(30_000);
      expect(current.roomError).toMatch(message);
      expect(fetchRoom).toHaveBeenCalledTimes(1);
    }
  );

  it("drops stale metadata and ignores a late response after navigation", async () => {
    let resolve!: (value: Response) => void;
    fetchRoom
      .mockResolvedValueOnce(Response.json({ room }))
      .mockReturnValueOnce(new Promise<Response>((done) => { resolve = done; }))
      .mockResolvedValueOnce(Response.json({ room: { ...room, name: "New" } }));
    await render("first");
    expect(current.room).toEqual(room);
    await render("second");
    expect(current.room).toBeNull();
    await render("third");
    expect(fetchRoom.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await act(async () => resolve(Response.json({ room })));
    expect(current.room?.name).toBe("New");
  });
});
