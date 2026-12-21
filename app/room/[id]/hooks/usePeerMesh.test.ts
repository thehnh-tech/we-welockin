// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePeerMesh } from "./usePeerMesh";

const clients: Client[] = [];
class Client extends EventEmitter {
  constructor() {
    super();
    clients.push(this);
  }
  open = true;
  disconnected = false;
  destroyed = false;
  reconnect = vi.fn(() => { this.disconnected = false; });
  destroy = vi.fn(() => {
    this.destroyed = true;
    this.emit("disconnected");
  });
}
vi.mock("peerjs", () => ({ default: Client, util: { defaultConfig: { iceServers: [] } } }));

const stream = {} as MediaStream;
const statusRef = { current: { muted: false, deep: false, away: false, tint: "" } };
const refuse = vi.fn();
const request = vi.fn<typeof fetch>();
let root: Root;
let current: ReturnType<typeof usePeerMesh>;
function Probe() {
  const value = usePeerMesh({
    roomId: "study", pseudo: "Ada", localStream: stream, statusRef, onRefused: refuse,
  });
  useEffect(() => { current = value; }, [value]);
  return null;
}

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(async () => {
  clients.length = 0;
  refuse.mockReset();
  request.mockReset().mockImplementation(async (_, init) => {
    const { peerId } = JSON.parse(String(init?.body));
    return Response.json({ peers: [{ peerId }], peerToken: "proof" });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", request);
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(createElement(Probe));
  });
  await vi.dynamicImportSettled();
  expect(clients).toHaveLength(1);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("signaling lifecycle", () => {
  it("does not report a successful join before server admission", async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await act(async () => { clients[0].emit("open", "first"); });
    expect(current.connected).toBe(false);
    expect(current.banner).toContain("server");
    await tick(2_500);
    expect(current.connected).toBe(true);
    expect(current.banner).toBeNull();
  });

  it("stops the old session and ignores late events when the broker claims the id", async () => {
    const old = clients[0];
    await act(async () => { old.emit("open", "first"); });
    act(() => { old.emit("error", { type: "unavailable-id" }); });
    expect(old.destroy).toHaveBeenCalledOnce();
    expect(current.connected).toBe(false);
    expect(request.mock.calls[1][1]?.method).toBe("DELETE");
    await tick(1_500);
    expect(clients).toHaveLength(2);
    await act(async () => {
      clients[1].emit("open", "second");
      old.emit("open", "obsolete");
      old.emit("error", { type: "network" });
    });
    expect(current.myPeerId).toBe("second");
    expect(current.banner).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("reconnects the broker without replacing a healthy session", async () => {
    const client = clients[0];
    await act(async () => { client.emit("open", "first"); });
    client.disconnected = true;
    act(() => { client.emit("disconnected"); });
    expect(current.banner).toContain("call service");
    await tick(1_500);
    expect(client.reconnect).toHaveBeenCalledOnce();
    await act(async () => { client.emit("open", "first"); });
    expect(current.banner).toBeNull();
    expect(client.destroy).not.toHaveBeenCalled();
    expect(JSON.parse(String(request.mock.calls[1][1]?.body)).peerToken).toBe("proof");
  });

  it("recovers when the broker never opens", async () => {
    await tick(8_000);
    expect(clients[0].destroy).toHaveBeenCalledOnce();
    expect(clients).toHaveLength(1);
    expect(current.connected).toBe(true);
    expect(current.myPeerId).toMatch(/^room-/);
    await act(async () => { clients[0].emit("open", "late"); });
    expect(current.myPeerId).toMatch(/^room-/);
  });

  it("leaves once on pagehide and rejoins after a back-forward cache restore", async () => {
    await act(async () => { clients[0].emit("open", "first"); });
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
    });
    await tick(60_000);
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE"]);
    expect(current.connected).toBe(false);
    await act(async () => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    expect(clients).toHaveLength(2);
    await act(async () => { clients[1].emit("open", "second"); });
    expect(current.myPeerId).toBe("second");
  });

  it("tears down calls and stops timers on a verification refusal", async () => {
    request.mockResolvedValueOnce(Response.json({ error: "verification_required" }, { status: 403 }));
    await act(async () => { clients[0].emit("open", "first"); });
    expect(refuse).toHaveBeenCalledWith("verification");
    expect(clients[0].destroy).toHaveBeenCalledOnce();
    expect(current.connected).toBe(false);
    await tick(60_000);
    expect(request).toHaveBeenCalledOnce();
  });
});
