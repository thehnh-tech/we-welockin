import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalResponseError, startRoomCall, type RoomSignal, type RoomSignalRequest } from "./roomCall";

class FakePc extends EventTarget {
  iceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = null;
  constructor(readonly config: RTCConfiguration) { super(); }
  addTrack = vi.fn();
  close = vi.fn();
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "initial" }));
  createAnswer = vi.fn(async () => ({ type: "answer", sdp: "initial" }));
  setRemoteDescription = vi.fn(async (_description: RTCSessionDescriptionInit) => {});
  setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    this.localDescription = { ...description, sdp: "host candidate" };
  });
}

const id = "389c4b87-7206-4893-a212-0243776ec131";
const offer: RoomSignal = { id, type: "offer", sdp: "remote offer\r\na=candidate:1" };
const answer: RoomSignal = { id, type: "answer", sdp: "remote answer\r\na=candidate:2" };
const poll = { id, type: "poll" };

function setup(myId = "a") {
  const signal = vi.fn<(body: RoomSignalRequest) => Promise<RoomSignal | null>>()
    .mockResolvedValue(null);
  const onStream = vi.fn();
  const onFailure = vi.fn();
  const tracks = [{ kind: "audio" }, { kind: "video" }];
  const stream = { getTracks: () => tracks } as unknown as MediaStream;
  const iceServers = [{ urls: "stun:example.org" }];
  const call = startRoomCall({
    myId, remoteId: "b", id, signal, onStream, onFailure, stream, iceServers,
  });
  const pc = call.pc as unknown as FakePc;
  return { pc, close: call.close, signal, onStream, onFailure, stream, tracks, iceServers };
}

describe("native room call", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", FakePc);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("publishes gathered candidates, rejects stale answers and stops polling after the handshake", async () => {
    const { pc, signal, onStream, onFailure, stream, tracks, iceServers, close } = setup();
    pc.iceGatheringState = "gathering";
    signal.mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...answer, id: "previous" })
      .mockResolvedValueOnce(offer)
      .mockResolvedValueOnce(answer);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pc.config).toEqual({ iceServers });
    for (const track of tracks) expect(pc.addTrack).toHaveBeenCalledWith(track, stream);
    expect(signal).not.toHaveBeenCalled();
    pc.localDescription = { type: "offer", sdp: "relay candidate" };
    pc.iceGatheringState = "complete";
    pc.dispatchEvent(new Event("icegatheringstatechange"));
    await vi.advanceTimersByTimeAsync(3_999);
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(signal.mock.calls).toEqual([
      [{ type: "offer", id, sdp: "relay candidate" }], [poll], [poll], [poll],
    ]);
    expect(pc.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "answer", sdp: answer.sdp });
    expect(onFailure).not.toHaveBeenCalled();
    const event = Object.assign(new Event("track"), { streams: [stream] });
    pc.dispatchEvent(event);
    close();
    pc.dispatchEvent(event);
    expect(onStream).toHaveBeenCalledExactlyOnceWith(stream);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for this attempt's offer before answering, even with an old slot", async () => {
    const { pc, signal, onFailure } = setup("z");
    signal.mockResolvedValueOnce({ ...offer, id: "previous" })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(offer);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(pc.createOffer).not.toHaveBeenCalled();
    expect(pc.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: "offer", sdp: offer.sdp });
    expect(signal.mock.calls).toEqual([
      [poll], [poll], [poll], [{ type: "answer", id, sdp: "host candidate" }],
    ]);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("bounds candidate gathering and retries a transient write without renegotiating", async () => {
    const { pc, signal, onFailure } = setup();
    pc.iceGatheringState = "gathering";
    signal.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(null).mockResolvedValueOnce(answer);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(signal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_001);
    expect(signal).toHaveBeenCalledTimes(3);
    expect(signal.mock.calls[1]).toEqual(signal.mock.calls[0]);
    expect(pc.createOffer).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("stops retrying network errors and reports a single failure", async () => {
    const { pc, signal, onFailure } = setup("z");
    signal.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(45_000);
    expect(signal).toHaveBeenCalledTimes(3);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("server"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a missing route as soon as both candidate lists are empty", async () => {
    const { signal, onFailure, pc } = setup("z");
    signal.mockResolvedValueOnce({ ...offer, sdp: "v=0\r\n" });
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.mock.calls[1][0].type).toBe("answer");
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("TURN relay"));
    expect(pc.close).toHaveBeenCalledOnce();
  });

  it("includes only a safe HTTP code if the signaling endpoint fails", async () => {
    const { signal, onFailure } = setup("z");
    signal.mockRejectedValue(new SignalResponseError(503));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("HTTP 503"));
  });

  it("enforces a total time limit even if the server never replies", async () => {
    const { pc, signal, onFailure } = setup("z");
    let resolve!: (response: RoomSignal) => void;
    signal.mockReturnValue(new Promise((done) => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(30_000);
    resolve(offer);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    expect(pc.close).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("in time"));
  });

  it("cancels while gathering without publishing or reporting a failure", async () => {
    const { pc, signal, close, onFailure } = setup();
    pc.iceGatheringState = "gathering";
    await vi.advanceTimersByTimeAsync(1);
    close();
    close();
    pc.dispatchEvent(new Event("icegatheringstatechange"));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(pc.close).toHaveBeenCalledOnce();
    expect(signal).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a rejected description without echoing its contents or polling again", async () => {
    const { pc, signal, onFailure } = setup("z");
    signal.mockResolvedValue(offer);
    pc.setRemoteDescription.mockRejectedValueOnce(new Error("sensitive details"));
    await vi.advanceTimersByTimeAsync(35_000);
    expect(signal).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith("The browsers could not negotiate a media connection.");
    expect(pc.close).toHaveBeenCalledOnce();
  });
});
