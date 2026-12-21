// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VideoTile from "@/components/VideoTile";
import { useLocalMedia } from "./useLocalMedia";

class Track extends EventTarget {
  constructor(readonly kind: "audio" | "video") {
    super();
  }
  muted = false;
  enabled = true;
  readyState = "live";
  stop = vi.fn(() => { this.readyState = "ended"; });
  interrupt() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

function devices() {
  const audio = new Track("audio");
  const video = new Track("video");
  const tracks = [audio, video];
  const stream = Object.assign(new EventTarget(), {
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
  }) as unknown as MediaStream;
  return { stream, audio, video, tracks };
}

let root: Root;
let container: HTMLDivElement;
const capture = vi.fn<() => Promise<MediaStream>>();
const play = vi.fn<() => Promise<void>>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear();
  capture.mockReset();
  play.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: capture },
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(navigator, "mediaDevices");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("local capture", () => {
  let media: ReturnType<typeof useLocalMedia>;
  function Room({ enabled, deep }: { enabled: boolean; deep: boolean }) {
    media = useLocalMedia(enabled, deep, "secret");
    return null;
  }
  const render = (enabled = true, deep = false) =>
    act(async () => root.render(createElement(Room, { enabled, deep })));

  beforeEach(() => { vi.useFakeTimers(); });

  it("restores camera-off and the effective Deep Focus mute on tab reload", async () => {
    const first = devices();
    const second = devices();
    capture.mockResolvedValueOnce(first.stream).mockResolvedValueOnce(second.stream);
    await render(true, true);
    act(() => media.toggleCam());
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.length).toBe(1);
    expect(JSON.parse(sessionStorage.getItem(sessionStorage.key(0)!)!))
      .toEqual({ muteMic: true, camOff: true });
    act(() => root.render(null));
    await render(false);
    await render();
    expect(media.muted).toBe(true);
    expect(media.camOff).toBe(true);
    expect(second.audio.enabled).toBe(false);
    expect(second.video.enabled).toBe(false);
  });

  it("works when tab storage is unavailable", async () => {
    const blocked = () => { throw new DOMException("Blocked", "SecurityError"); };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    const { stream } = devices();
    capture.mockResolvedValueOnce(stream);
    await render();
    window.dispatchEvent(new Event("pagehide"));
    expect(media.localStream).toBe(stream);
  });

  it("replaces a dead device without re-enabling the camera or a Deep Focus mic", async () => {
    const first = devices();
    const second = devices();
    capture.mockResolvedValueOnce(first.stream).mockResolvedValueOnce(second.stream);
    await render();
    act(() => media.toggleCam());
    act(() => first.video.interrupt());
    expect(media.localStream).toBeNull();
    expect(first.audio.stop).toHaveBeenCalledTimes(1);
    await render(true, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(media.localStream).toBe(second.stream);
    expect(second.audio.enabled).toBe(false);
    expect(second.video.enabled).toBe(false);
    await render();
    expect(second.audio.enabled).toBe(true);
    expect(second.video.enabled).toBe(false);
  });

  it("only repairs a prolonged interruption of an enabled, visible device", async () => {
    const first = devices();
    const second = devices();
    capture.mockResolvedValueOnce(first.stream).mockResolvedValueOnce(second.stream);
    await render();
    act(() => media.toggleMute());
    first.audio.muted = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(capture).toHaveBeenCalledTimes(1);
    first.video.muted = true;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(capture).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(media.localStream).toBe(second.stream);
    expect(second.audio.enabled).toBe(false);
  });

  it("does not repeat a denied prompt and can recover on a user retry", async () => {
    const next = devices();
    capture.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"))
      .mockResolvedValueOnce(next.stream);
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(media.mediaError).toMatch(/permission denied/i);
    await act(async () => media.retryMedia());
    expect(media.mediaError).toBeNull();
    expect(media.localStream).toBe(next.stream);
  });

  it("bounds retries when the device remains busy", async () => {
    capture.mockRejectedValue(new DOMException("Busy", "NotReadableError"));
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(capture).toHaveBeenCalledTimes(3);
    expect(media.mediaError).toMatch(/another app/);
  });

  it("stops late tracks when access was revoked during a pending request", async () => {
    const late = devices();
    let finish!: (stream: MediaStream) => void;
    capture.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await render();
    await render(false);
    await act(async () => finish(late.stream));
    expect(media.localStream).toBeNull();
    expect(late.audio.stop).toHaveBeenCalledOnce();
    expect(late.video.stop).toHaveBeenCalledOnce();
  });
});

describe("remote playback", () => {
  const render = (stream: MediaStream | null, muted = false, camOff = false) =>
    act(async () => root.render(createElement(VideoTile, { stream, username: "Ana", muted, camOff })));
  const video = () => container.querySelector("video")!;
  const button = () => container.querySelector("button");

  it("keeps the picture on autoplay refusal and enables sound on a gesture", async () => {
    const { stream } = devices();
    play.mockRejectedValueOnce(new DOMException("Gesture", "NotAllowedError"));
    await render(stream);
    expect(play).toHaveBeenCalledTimes(2);
    expect(video().muted).toBe(true);
    expect(button()?.textContent).toBe("Enable sound");
    await act(async () => button()!.click());
    expect(video().muted).toBe(false);
    expect(button()).toBeNull();
    await render(stream, true);
    expect(video().muted).toBe(true);
    await render(stream, false);
    expect(video().muted).toBe(false);
  });

  it("retries an unexpected pause once before offering a playback button", async () => {
    await render(devices().stream);
    const pause = async () => { video().dispatchEvent(new Event("pause")); };
    await act(pause);
    expect(play).toHaveBeenCalledTimes(2);
    await act(pause);
    expect(play).toHaveBeenCalledTimes(2);
    expect(button()?.textContent).toBe("Retry playback");
    await act(async () => button()!.click());
    expect(button()).toBeNull();
  });

  it("handles late video tracks and the remote camera-off status", async () => {
    const { stream, tracks, video: camera } = devices();
    tracks.pop();
    await render(stream);
    expect(video().classList.contains("opacity-0")).toBe(true);
    camera.muted = true;
    tracks.push(camera);
    act(() => { stream.dispatchEvent(new Event("addtrack")); });
    camera.muted = false;
    act(() => { camera.dispatchEvent(new Event("unmute")); });
    expect(video().classList.contains("opacity-0")).toBe(false);
    await render(stream, false, true);
    expect(video().classList.contains("opacity-0")).toBe(true);
    await render(stream, false, false);
    act(() => camera.interrupt());
    expect(video().classList.contains("opacity-0")).toBe(true);
  });

  it("ignores a late play failure from an obsolete stream and clears the source", async () => {
    let fail!: (error: DOMException) => void;
    play.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await render(devices().stream);
    const second = devices();
    await render(second.stream);
    await act(async () => fail(new DOMException("Denied", "NotAllowedError")));
    expect(video().srcObject).toBe(second.stream);
    expect(video().muted).toBe(false);
    expect(button()).toBeNull();
    await render(null);
    expect(video().srcObject).toBeNull();
  });
});
