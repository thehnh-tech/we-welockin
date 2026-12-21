import { EventEmitter } from "node:events";
import type PeerJS from "peerjs";
import type { MediaConnection } from "peerjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIDEO_MAX_BITRATE } from "@/lib/constants";
import { createMeshCalls } from "./meshCalls";
import { startRoomCall } from "./roomCall";

vi.mock("./roomCall", () => ({ startRoomCall: vi.fn() }));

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
  const peer = { open: true, call: vi.fn(makeCall) };
  const callbacks = { onStream: vi.fn(), onIssue: vi.fn(), refresh: vi.fn() };
  const mesh = createMeshCalls({
    myId, iceServers: [], signal: vi.fn(), stream: {} as MediaStream, peer: peer as unknown as PeerJS, ...callbacks,
  });
  return {
    ...callbacks, ...mesh, dial: peer.call, peer,
    call: (index = 0) => peer.call.mock.results[index].value as ReturnType<typeof makeCall>,
    incoming: (offer: ReturnType<typeof makeCall>) => mesh.incoming(offer as unknown as MediaConnection),
  };
}

describe("room media calls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(startRoomCall).mockReset().mockImplementation(() => ({
      pc: makeCall("room").peerConnection as unknown as RTCPeerConnection, close: vi.fn(),
    }));
  });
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

  it("handles EXPIRE only for an unanswered outgoing call and accepts a reverse offer", () => {
    const mesh = setup();
    mesh.sync([member("b"), member("c")]);
    mesh.call(1).connect();
    mesh.unavailable("Could not connect to peer c");
    expect(mesh.call(1).close).not.toHaveBeenCalled();
    mesh.unavailable("Could not connect to peer b");
    expect(mesh.call().close).toHaveBeenCalledOnce();
    const inbound = makeCall("b");
    mesh.incoming(inbound);
    mesh.unavailable("Could not connect to peer b");
    inbound.connect();
    vi.advanceTimersByTime(4_000);
    expect(mesh.refresh).toHaveBeenCalledOnce();
    expect(inbound.answer).toHaveBeenCalledOnce();
    expect(inbound.close).not.toHaveBeenCalled();
    expect(mesh.dial).toHaveBeenCalledTimes(2);
    mesh.dispose();
  });

  it("stops redialing an unavailable participant who left the roster", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    mesh.unavailable("Could not connect to peer b");
    mesh.sync([]);
    vi.advanceTimersByTime(35_000);
    expect(mesh.dial).toHaveBeenCalledOnce();
    expect(mesh.fallbackStatus()).toEqual([]);
  });

  it("waits for the socket to open before signaling", () => {
    const mesh = setup();
    mesh.peer.open = false;
    mesh.sync([member("b")]);
    expect(mesh.dial).not.toHaveBeenCalled();
    mesh.peer.open = true;
    mesh.sync([member("b")]);
    expect(mesh.dial).toHaveBeenCalledOnce();
    mesh.dispose();
  });

  it("keeps only the latest offer if admission races a retry", () => {
    const mesh = setup("z");
    const first = makeCall("a");
    const last = makeCall("a");
    mesh.incoming(first);
    mesh.incoming(last);
    mesh.sync([member("a")]);
    expect(first.close).toHaveBeenCalledOnce();
    expect(first.answer).not.toHaveBeenCalled();
    expect(last.answer).toHaveBeenCalledOnce();
    mesh.dispose();
  });

  it("switches one pair after repeated EXPIRE and agrees on a new id after repair", () => {
    const alice = setup("a");
    const bob = setup("b");
    alice.sync([member("b"), member("c")]);
    alice.call(1).connect();
    alice.unavailable("Could not connect to peer b");
    vi.advanceTimersByTime(1_000);
    alice.unavailable("Could not connect to peer b");
    const report = (peerId: string, mesh: ReturnType<typeof setup>) => ({
      peerId, status: { ...member(peerId).status, fallback: mesh.fallbackStatus() },
    });
    const sync = () => {
      bob.sync([report("a", alice)]);
      alice.sync([report("b", bob), member("c")]);
    };
    sync();
    sync();
    const attempts = () => vi.mocked(startRoomCall).mock.calls.map(([opts]) => opts.id);
    expect(attempts()).toHaveLength(2);
    expect(attempts()[0]).toBe(attempts()[1]);
    alice.repair();
    sync();
    expect(attempts()).toHaveLength(4);
    expect(attempts()[2]).toBe(attempts()[3]);
    expect(attempts()[2]).not.toBe(attempts()[0]);
    expect(alice.call(1).close).not.toHaveBeenCalled();
    alice.dispose();
    bob.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains a healthy link through broker reconnection and replaces only unanswered offers", () => {
    const mesh = setup();
    mesh.sync([member("b"), member("c")]);
    mesh.call(1).connect();
    mesh.brokerReopened();
    expect(mesh.call().close).toHaveBeenCalledOnce();
    expect(mesh.call(1).close).not.toHaveBeenCalled();
    mesh.sync([member("b"), member("c")]);
    expect(mesh.dial).toHaveBeenCalledTimes(3);
    mesh.dispose();
  });

  it("bounds retries without answer or close, and manual repair can try again", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    vi.advanceTimersByTime(180_000);
    mesh.sync([member("b")]);
    expect(mesh.dial).toHaveBeenCalledTimes(2);
    expect(mesh.call().close).toHaveBeenCalledOnce();
    expect(mesh.fallbackStatus()).toEqual([{ peerId: "b", nonce: expect.any(String) }]);
    expect(mesh.onIssue).toHaveBeenLastCalledWith("b", expect.stringContaining("reopen"));
    mesh.repair();
    mesh.call(2).connect();
    expect(mesh.onIssue).toHaveBeenLastCalledWith("b", null);
    expect(mesh.call(2).video.setParameters).toHaveBeenCalledWith({
      encodings: [{ maxBitrate: VIDEO_MAX_BITRATE }],
    });
  });

  it("does not show a remote tile or cancel the deadline until ICE connects", () => {
    const mesh = setup();
    mesh.sync([member("b")]);
    mesh.call().emit("stream", {});
    vi.advanceTimersByTime(20_000);
    expect(mesh.dial).toHaveBeenCalledTimes(2);
    expect(mesh.onStream).not.toHaveBeenCalled();
  });

  it("reports relay status, safe codes and received packet counts without identifying data", async () => {
    const mesh = setup();
    mesh.sync([member("private-peer-id")]);
    const pc = mesh.call().peerConnection;
    Object.assign(pc, {
      localDescription: { type: "offer", sdp: "private local data" },
      remoteDescription: { type: "answer", sdp: "private remote data typ relay " },
    });
    pc.dispatchEvent(Object.assign(new Event("icecandidateerror"), {
      url: "turn:private.example.com", errorCode: 701, errorText: "private details",
    }));
    expect(mesh.diagnostics()[0]).toContain("TURN remote (701)");
    pc.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: { type: "relay" } }));
    pc.getStats.mockResolvedValue([
      { type: "inbound-rtp", kind: "video", packetsReceived: 18 },
      { type: "inbound-rtp", kind: "audio", packetsReceived: 27 },
    ]);
    mesh.call().connect();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(mesh.diagnostics()[0]).toContain("TURN local + remote");
    expect(mesh.diagnostics()[0]).toContain("audio 27 · video 18");
    expect(mesh.diagnostics()[0]).not.toMatch(/private|701/);
    mesh.dispose();
  });

  it("only resumes exhausted links after connectivity returns", () => {
    const mesh = setup();
    mesh.sync([member("b"), member("c")]);
    mesh.call(1).connect();
    mesh.repair(true);
    expect(mesh.dial).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    mesh.repair(true);
    expect(mesh.dial).toHaveBeenCalledTimes(4);
    expect(mesh.call(1).close).not.toHaveBeenCalled();
    mesh.dispose();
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
