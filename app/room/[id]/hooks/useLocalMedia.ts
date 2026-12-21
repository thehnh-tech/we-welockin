import { useEffect, useLayoutEffect, useRef, useState } from "react";

const PREFS_KEY = "wlis_media_v1";
const RETRY_DELAYS = [1_000, 3_000];
const STABLE_MS = 30_000;
const INTERRUPTED_MS = 12_000;

function mediaMessage(name: string) {
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Permission denied. Allow camera and microphone access in your browser.";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "No camera or microphone found. Check your devices.";
    case "NotReadableError":
      return "Your camera or mic may be in use by another app. Close it and try again.";
    case "Interrupted":
      return "Your camera or mic stopped responding. Check your devices and try again.";
    default:
      return "Couldn't access your camera or mic.";
  }
}

type Preferences = { muteMic: boolean; camOff: boolean };

function applyPreferences(stream: MediaStream, prefs: Preferences) {
  for (const track of stream.getTracks()) {
    track.enabled = track.kind === "audio" ? !prefs.muteMic : !prefs.camOff;
  }
}

// Only carry choices into a reload of this tab. Never store a room code or
// URL. Access can fail in private browsing or with storage disabled.
function restoreChoices() {
  try {
    const navigation = performance.getEntriesByType?.("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (navigation && navigation.type !== "reload") return null;
    const value = JSON.parse(sessionStorage.getItem(PREFS_KEY) ?? "null");
    if (value) {
      // A later in-app navigation in this document is no longer the reload.
      sessionStorage.removeItem(PREFS_KEY);
      return { muteMic: value.muteMic === true, camOff: value.camOff === true };
    }
  } catch {}
  return null;
}

export function useLocalMedia(enabled: boolean, deep: boolean, roomId?: string) {
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const prefs = useRef<Preferences>({ muteMic: deep, camOff: false });

  useLayoutEffect(() => {
    if (!roomId) return;
    const restore = () => {
      const saved = restoreChoices();
      if (!saved) return;
      setMuted(saved.muteMic);
      setCamOff(saved.camOff);
    };
    restore();
    const save = () => {
      try {
        sessionStorage.setItem(PREFS_KEY, JSON.stringify(prefs.current));
      } catch {}
    };
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [roomId]);

  // Keep the user's own mute choice separate from Deep Focus. A replacement
  // stream must have the latest settings before anyone can send its tracks.
  useLayoutEffect(() => {
    prefs.current = { muteMic: muted || deep, camOff };
    if (localStream) applyPreferences(localStream, prefs.current);
  }, [localStream, muted, deep, camOff]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let retries = 0;
    let mutedSince: number | null = null;
    const resetMuteTimer = () => { mutedSince = null; };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let monitor: ReturnType<typeof setInterval> | undefined;

    function release() {
      clearInterval(monitor);
      for (const track of stream?.getTracks() ?? []) {
        track.removeEventListener("ended", interrupted);
        track.stop();
      }
      stream = null;
      setLocalStream(null);
    }

    function recover(name: string) {
      const delay = RETRY_DELAYS[retries++];
      if (delay === undefined) {
        setMediaError(mediaMessage(name));
        return;
      }
      timer = setTimeout(() => {
        if (document.hidden) {
          document.addEventListener("visibilitychange", resume);
        } else {
          void acquire();
        }
      }, delay);
    }

    function resume() {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", resume);
      void acquire();
    }

    function interrupted() {
      if (!stream || cancelled) return;
      release();
      recover("Interrupted");
    }

    async function acquire() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setMediaError("Open this room over HTTPS in a browser with camera and microphone support.");
        return;
      }
      let next: MediaStream;
      try {
        next = await navigator.mediaDevices.getUserMedia({
          // Small tiles, up to five parallel video encodes.
          video: {
            width: { ideal: 640 },
            height: { ideal: 480 },
            frameRate: { ideal: 20 },
          },
          audio: true,
        });
      } catch (error) {
        if (cancelled) return;
        const name = (error as DOMException)?.name ?? "";
        if (name === "NotReadableError" || name === "AbortError") recover(name);
        else setMediaError(mediaMessage(name));
        return;
      }
      if (cancelled) {
        next.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = next;
      applyPreferences(stream, prefs.current);
      const tracks = stream.getTracks();
      for (const track of tracks) track.addEventListener("ended", interrupted);
      setLocalStream(stream);

      // Mobile browsers can suspend capture while the tab is hidden. Allow
      // time to resume before treating a still-muted device as a failure.
      resetMuteTimer();
      const started = Date.now();
      monitor = setInterval(() => {
        if (tracks.some((track) => track.readyState === "ended")) {
          interrupted();
          return;
        }
        const now = Date.now();
        if (!document.hidden && tracks.some((track) => track.enabled && track.muted)) {
          mutedSince ??= now;
          if (now - mutedSince >= INTERRUPTED_MS) interrupted();
        } else {
          mutedSince = null;
          if (now - started >= STABLE_MS) retries = 0;
        }
      }, 2_000);
    }

    document.addEventListener("visibilitychange", resetMuteTimer);
    void acquire();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", resetMuteTimer);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      release();
      setMediaError(null);
    };
  }, [enabled, attempt]);

  return {
    localStream: enabled ? localStream : null,
    mediaError: enabled ? mediaError : null,
    muted,
    camOff,
    toggleMute: () => setMuted((value) => !value),
    toggleCam: () => setCamOff((value) => !value),
    retryMedia: () => setAttempt((value) => value + 1),
  };
}
