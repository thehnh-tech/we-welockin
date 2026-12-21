import { EventEmitter } from "node:events";
import type PeerJS from "peerjs";
import type { MediaConnection } from "peerjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIDEO_MAX_BITRATE } from "@/lib/constants";
import { createMeshCalls } from "./meshCalls";

function makeCall(peer: string) {
  const video = {
    track: { kind: "video" },
    getParameters: () => ({ encodings: [{}] }),
    setParameters: vi.fn(async () => {}),
  };
  const pc = Object.assign(new EventTarget(), {
    connectionState: "new",
    iceConnectionState: "new",
    getSenders: () => [video],
    getStats: vi.fn(async () => [] as { type: string; kind: string; packetsReceived: number }[]),
  });
  const call = Object.assign(new EventEmitter(), {
    peer, open: false, peerConnection: pc, video,
    dataChannel: Object.assign(new EventTarget(), { readyState: "open", send: vi.fn() }),
    answer: vi.fn(),
    // Real PeerJS can close an unanswered call without emitting "close".
    close: vi.fn(),
    connect(tracks: { kind: string; muted: boolean; readyState: string }[] = []) {
      this.open = true;
      pc.connectionState = "connected";
      pc.dispatchEvent(new Event("connectionstatechange"));
      call.emit("stream", { id: peer, getTracks: () => tracks });
    },
  });
  return call;
}

const member = (peerId: string) => ({
  peerId, status: { muted: false, camOff: false, deep: false, away: false },
});

function setup(myId = "a") {
  const peer = { call: vi.fn(makeCall) };
  const callbacks = { onStream: vi.fn(), onIssue: vi.fn(), refresh: vi.fn() };
  const mesh = createMeshCalls({
    myId, stream: {} as MediaStream, peer: peer as unknown as PeerJS, ...callbacks,
  });
  return {
    ...callbacks, ...mesh, dial: peer.call,
    call: (index = 0) => peer.call.mock.results[index].value as ReturnType<typeof makeCall>,
    incoming: (offer: ReturnType<typeof makeCall>) => mesh.incoming(offer as unknown as MediaConnection),
  };
}

describe("room media calls", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("only answers a pending offer after admission and expires unknown callers", () => {
    const mesh = setup("z");
    const early = makeCall("a");
    const stranger = makeCall("x");
    mesh.incoming(early);
    mesh.incoming(stranger);
    vi.advanceTimersByTime(500);
    expect(mesh.refresh).toHaveBeenCalledTimes(1);
    expect(early.answer).not.toHaveBeenCalled();
    mesh.sync([member("a")]);
    expect(early.answer).toHaveBeenCalledOnce();
    early.connect();
    vi.advanceTimersByTime(20_000);
    expect(stranger.answer).not.toHaveBeenCalled();
    expect(stranger.close).toHaveBeenCalledOnce();
    expect(mesh.dial).not.toHaveBeenCalled();
  });

  it("initiates after a short wait when the other participant has not seen us yet", () => {
    const mesh = setup("z");
    mesh.sync([member("a")]);
    expect(mesh.dial).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_500);
    expect(mesh.dial).toHaveBeenCalledOnce();
    mesh.dispose();
  });

  it("sends a hint only on confirmed media changes and coalesces incoming hints", () => {
    const mesh = setup();
    mesh.sync([member("a"), member("b")]);
    const call = mesh.call();
    call.emit("willCloseOnRemote");
    const self = member("a");
    self.status.camOff = true;
    mesh.sync([self, member("b")]);
    mesh.sync([self, member("b")]);
    expect(call.dataChannel.send).toHaveBeenCalledOnce();
    const data = call.dataChannel.send.mock.calls[0][0];
    const hint = () => call.dataChannel.dispatchEvent(new MessageEvent("message", { data }));
    hint();
    hint();
    vi.advanceTimersByTime(300);
    expect(mesh.refresh).toHaveBeenCalledOnce();
    hint();
    vi.advanceTimersByTime(1_000);
    expect(mesh.refresh).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(3_000);
    expect(mesh.refresh).toHaveBeenCalledTimes(2);
    mesh.dispose();
    hint();
    vi.advanceTimersByTime(10_000);
    expect(mesh.refresh).toHaveBeenCalledTimes(2);
  });

  it("bounds retries without answer or close, and manual repair can try again", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    vi.advanceTimersByTime(180_000);
    mesh.sync([member("b")]);
    expect(mesh.dial).toHaveBeenCalledTimes(4);
    expect(mesh.call().close).toHaveBeenCalledOnce();
    expect(mesh.onIssue).toHaveBeenLastCalledWith("b", expect.stringContaining("network"));
    mesh.repair();
    mesh.call(4).connect();
    expect(mesh.onIssue).toHaveBeenLastCalledWith("b", null);
    expect(mesh.call(4).video.setParameters).toHaveBeenCalledWith({
      encodings: [{ maxBitrate: VIDEO_MAX_BITRATE }],
    });
  });

  it("a stream event before ICE is connected does not cancel the negotiation deadline", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    mesh.call().emit("stream", {});
    vi.advanceTimersByTime(20_000);
    expect(mesh.dial).toHaveBeenCalledTimes(2);
    expect(mesh.onStream).toHaveBeenLastCalledWith("b", null);
  });

  it("recovers from a brief disconnect and only retries the peer that actually failed", () => {
    const mesh = setup();
    mesh.sync([member("b"), member("c")]);
    const call = mesh.call();
    const pc = call.peerConnection;
    call.connect();
    mesh.call(1).connect();
    pc.iceConnectionState = "disconnected";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    vi.advanceTimersByTime(2_000);
    pc.iceConnectionState = "connected";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    vi.advanceTimersByTime(7_000);
    expect(mesh.onIssue).not.toHaveBeenCalled();
    pc.iceConnectionState = "failed";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    expect(mesh.onStream).toHaveBeenLastCalledWith("b", null);
    vi.advanceTimersByTime(1_000);
    expect(mesh.dial).toHaveBeenCalledTimes(3);
    expect(mesh.call(1).close).not.toHaveBeenCalled();
    mesh.call(2).connect();
    call.emit("stream", { id: "obsolete" });
    call.emit("close");
    expect(mesh.onStream).toHaveBeenLastCalledWith("b", expect.objectContaining({ id: "b" }));
    expect(mesh.onIssue).toHaveBeenLastCalledWith("b", null);
  });

  it("lets the receiver redial after asymmetric loss and resolves simultaneous offers", () => {
    const mesh = setup("z");
    mesh.sync([member("a")]);
    const initial = makeCall("a");
    mesh.incoming(initial);
    initial.connect();
    initial.emit("error", new Error("connection failed"));
    vi.advanceTimersByTime(3_000);
    expect(mesh.dial).toHaveBeenCalledOnce();
    const offer = makeCall("a");
    mesh.incoming(offer);
    expect(mesh.call().close).toHaveBeenCalledOnce();
    expect(offer.answer).toHaveBeenCalledOnce();
    const caller = setup("a");
    caller.sync([member("z")]);
    const collision = makeCall("z");
    caller.incoming(collision);
    expect(collision.answer).not.toHaveBeenCalled();
    expect(collision.close).toHaveBeenCalledOnce();
    expect(caller.call().close).not.toHaveBeenCalled();
  });

  it.each(["audio", "video"])("detects a stalled %s path despite progress on the other track", async (kind) => {
    const mesh = setup();
    const remote = member("b");
    remote.status.camOff = kind === "video";
    remote.status.deep = kind === "audio";
    mesh.sync([remote]);
    let packets = 1;
    mesh.call().peerConnection.getStats.mockImplementation(async () =>
      ["audio", "video"].map((track) => ({
        type: "inbound-rtp", kind: track, packetsReceived: track === kind ? 1 : packets++,
      }))
    );
    mesh.call().connect();
    await vi.advanceTimersByTimeAsync(24_000);
    expect(mesh.onIssue).not.toHaveBeenCalled();
    mesh.sync([member("b")]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mesh.onIssue).toHaveBeenCalledWith("b", expect.stringMatching(new RegExp(kind, "i")));
    expect(mesh.call().close).toHaveBeenCalledOnce();
  });

  it("detects zero inbound packets only with supporting track evidence", async () => {
    const mesh = setup();
    mesh.sync([member("b"), member("c")]);
    const silent = { kind: "audio", muted: true, readyState: "live" };
    mesh.call().connect([silent, { ...silent, kind: "video" }]);
    mesh.call(1).connect([{ ...silent, muted: false }]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mesh.onIssue).toHaveBeenCalledOnce();
    expect(mesh.call().close).toHaveBeenCalledOnce();
    mesh.repair();
    expect(mesh.call(1).close).not.toHaveBeenCalled();
    expect(mesh.dial).toHaveBeenCalledTimes(3);
  });

  it("reconnects a receiver whose expected track ended", async () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    mesh.call().connect([{ kind: "video", muted: false, readyState: "ended" }]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(mesh.onIssue).toHaveBeenCalledWith("b", expect.stringContaining("Video"));
  });

  it("does not report an ordinary departure as a failed call", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    mesh.call().emit("close");
    vi.advanceTimersByTime(300);
    expect(mesh.refresh).toHaveBeenCalledOnce();
    mesh.sync([]);
    vi.advanceTimersByTime(20_000);
    expect(mesh.onIssue).not.toHaveBeenCalled();
    expect(mesh.dial).toHaveBeenCalledOnce();
  });

  it("cancels timers, pending calls and issue state on departure or teardown", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    mesh.call().emit("error", new Error("failed"));
    mesh.sync([]);
    expect(mesh.onIssue).toHaveBeenLastCalledWith("b", null);
    const pending = makeCall("x");
    mesh.incoming(pending);
    mesh.dispose();
    expect(pending.close).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(90_000);
    expect(mesh.dial).toHaveBeenCalledOnce();
    expect(mesh.refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
