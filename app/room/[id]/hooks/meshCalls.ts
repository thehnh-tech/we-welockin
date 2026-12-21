import type PeerJS from "peerjs";
import type { MediaConnection } from "peerjs";
import { VIDEO_MAX_BITRATE } from "@/lib/constants";
import { ROOM_CAPACITY } from "@/lib/store/sanitize";

type Status = { muted: boolean; deep: boolean; camOff?: boolean; away?: boolean };
type Member = { peerId: string; status: Status };
type Timer = ReturnType<typeof setTimeout>;
type Link = {
  status: Status;
  failures: number;
  retry?: Timer;
  call?: MediaConnection;
  detach?: () => void;
  issue?: string;
};

// The lower id normally calls first. A newcomer with the higher id can
// otherwise wait a full heartbeat before the existing member discovers it.
const OFFER_WAIT_MS = 2_500;
const STATUS_HINT = "wl:media-changed";
const SETUP_MS = 18_000;
const GRACE_MS = 6_000;
const RETRIES_MS = [1_000, 3_000, 8_000];

// A full room sends five simultaneous video encodes. Reapply after SDP
// negotiation because sender parameters may be unavailable beforehand.
function capBitrate(pc: RTCPeerConnection) {
  try {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== "video") continue;
      const params = sender.getParameters();
      if (!params.encodings?.length) params.encodings = [{}];
      if (params.encodings[0].maxBitrate === VIDEO_MAX_BITRATE) continue;
      params.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
      sender.setParameters(params).catch(() => {});
    }
  } catch {
    // Optional on older browsers.
  }
}

// ontrack is fired during SDP negotiation, before any media necessarily
// arrives. Check packets independently so healthy audio can't mask lost video.
function monitorRtp(
  pc: RTCPeerConnection,
  link: Link,
  tracks: () => MediaStreamTrack[],
  fail: (message: string) => void
) {
  const samples = new Map<string, { packets: number; unchanged: number }>();
  let stopped = false;
  let timer: Timer;
  const sample = async () => {
    const counts = new Map<string, number>();
    try {
      const report = await pc.getStats();
      report.forEach((stat) => {
        if (stat.type !== "inbound-rtp" || !Number.isFinite(stat.packetsReceived)) return;
        const kind = stat.kind ?? stat.mediaType;
        if (kind === "audio" || kind === "video") {
          counts.set(kind, (counts.get(kind) ?? 0) + stat.packetsReceived);
        }
      });
    } catch {
      // Older browsers can still signal a muted or ended receiver track.
      counts.clear();
    }
    if (stopped) return;
    const { away, deep, muted, camOff } = link.status;
    for (const kind of ["audio", "video"]) {
      const disabled = kind === "audio" ? muted || deep : camOff;
      const incoming = tracks().filter((track) => track.kind === kind);
      const ended = incoming.length && incoming.every((track) => track.readyState === "ended");
      // If no packets arrived at all there may be no inbound-rtp records.
      // Missing stats alone are inconclusive without a muted/ended track.
      const stalled = incoming.length && incoming.every((track) => track.muted);
      if (disabled || away || (typeof document !== "undefined" && document.hidden) ||
          (!counts.size && !stalled && !ended)) {
        samples.delete(kind);
        continue;
      }
      const packets = counts.get(kind) ?? 0;
      const prev = samples.get(kind);
      const unchanged = prev?.packets === packets ? prev.unchanged + 1 : 0;
      samples.set(kind, { packets, unchanged });
      if (ended || unchanged >= 4) {
        fail(kind === "audio" ? "Audio stopped arriving." : "Video stopped arriving.");
        return;
      }
    }
    if (!stopped) timer = setTimeout(sample, 4_000);
  };
  timer = setTimeout(sample, 4_000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function close(call: MediaConnection) {
  try {
    call.close();
  } catch {
    // PeerJS may already have torn down this connection.
  }
}

export function createMeshCalls(opts: {
  peer: PeerJS;
  myId: string;
  stream: MediaStream;
  onStream: (id: string, stream: MediaStream | null) => void;
  onIssue: (id: string, message: string | null) => void;
  refresh: () => void;
}) {
  const { myId, peer, stream, onStream, onIssue, refresh } = opts;
  const links = new Map<string, Link>();
  const pending = new Map<string, { call: MediaConnection; timer: Timer }>();
  let disposed = false;
  let refreshTimer: Timer | undefined;
  let lastStatus: Status | undefined;
  let hintTimer: Timer | undefined;
  let nextHint = 0;

  // PeerJS already opens an auxiliary channel on each media call. A hint
  // only triggers a server read, never a change of identity or media state.
  // Limit unsolicited polls across the whole mesh to 15 per minute.
  function handleHint(event: MessageEvent) {
    if (event.data !== STATUS_HINT || hintTimer || disposed) return;
    hintTimer = setTimeout(() => {
      hintTimer = undefined;
      nextHint = Date.now() + 4_000;
      requestRoster();
    }, Math.max(0, nextHint - Date.now()));
  }

  function notifyChange(status: Status) {
    const previous = lastStatus;
    lastStatus = status;
    if (!previous || (previous.muted === status.muted && previous.camOff === status.camOff)) return;
    for (const link of links.values()) {
      const channel = link.call?.dataChannel;
      if (channel?.readyState === "open") {
        try {
          channel.send(STATUS_HINT);
        } catch {
          // Normal heartbeats cover older peers and channels closing mid-send.
        }
      }
    }
  }

  function requestRoster() {
    refreshTimer ??= setTimeout(() => {
      refreshTimer = undefined;
      refresh();
    }, 250);
  }

  function report(id: string, link: Link, message?: string) {
    if (link.issue === message) return;
    link.issue = message;
    onIssue(id, message ?? null);
  }

  // A pre-answer PeerJS close may never emit "close". Retire the call first
  // so late events cannot overwrite a replacement or remove its stream.
  function retire(link: Link) {
    clearTimeout(link.retry);
    link.retry = undefined;
    const call = link.call;
    link.call = undefined;
    link.detach?.();
    link.detach = undefined;
    if (call) close(call);
  }

  function retry(id: string, link: Link, reason: string) {
    retire(link);
    const delay = RETRIES_MS[link.failures++];
    if (delay === undefined) {
      report(id, link, reason + " Check your network and try reconnecting.");
      return;
    }
    report(id, link, reason + " Reconnecting…");
    // The receiver must also recover when only its inbound path breaks.
    // Give the normal caller first chance to redial, then take over.
    link.retry = setTimeout(() => dial(id, link), delay + (myId < id ? 0 : 2_000));
  }

  function dial(id: string, link: Link) {
    link.retry = undefined;
    if (disposed || links.get(id) !== link || link.call) return;
    if (peer.disconnected || peer.destroyed) return; // sync resumes on open
    try {
      const call = peer.call(id, stream);
      if (call) return attach(link, call, false);
    } catch {
      // A synchronous offer failure must not abort the rest of the roster.
    }
    retry(id, link, "Could not start a call.");
  }

  function attach(link: Link, call: MediaConnection, inbound: boolean) {
    const id = call.peer;
    retire(link);
    link.call = call;
    const current = () => !disposed && link.call === call;
    const fail = (message: string) => {
      if (current()) retry(id, link, message);
    };
    let remote: MediaStream | undefined;
    let pc: RTCPeerConnection | undefined;
    let grace: Timer | undefined;
    let stable: Timer | undefined;
    let stopStats: (() => void) | undefined;
    const deadline = setTimeout(() => fail("The call did not connect."), SETUP_MS);
    const check = () => {
      if (!current() || !pc) return;
      const states = [pc.connectionState, pc.iceConnectionState];
      if (states.includes("failed") || states.includes("closed")) {
        fail("The media connection failed.");
      } else if (states.includes("disconnected")) {
        grace ??= setTimeout(() => fail("The media connection dropped."), GRACE_MS);
      } else if (remote && (states.includes("connected") || states.includes("completed"))) {
        clearTimeout(deadline);
        clearTimeout(grace);
        grace = undefined;
        report(id, link);
        // Repeatedly connecting without any RTP must still exhaust retries.
        stable ??= setTimeout(() => { link.failures = 0; }, 35_000);
        stopStats ??= monitorRtp(pc, link, () => remote?.getTracks() ?? [], fail);
      }
    };
    let channel: RTCDataChannel | undefined;
    call.on("willCloseOnRemote", () => {
      if (!current()) return;
      channel = call.dataChannel;
      channel?.addEventListener("message", handleHint);
    });
    link.detach = () => {
      channel?.removeEventListener("message", handleHint);
      clearTimeout(deadline);
      clearTimeout(grace);
      clearTimeout(stable);
      stopStats?.();
      pc?.removeEventListener("connectionstatechange", check);
      pc?.removeEventListener("iceconnectionstatechange", check);
      if (remote) onStream(id, null);
    };
    call.on("error", () => fail("The media connection failed."));
    call.on("close", () => {
      if (!current()) return;
      retire(link);
      // Closing a tab is normal. Allow a fresh roster to remove the member
      // before showing a warning or trying to connect to a departed peer.
      requestRoster();
      link.retry = setTimeout(() => retry(id, link, "The call closed."), 2_500);
    });
    call.on("stream", (received) => {
      if (!current() || !received) return;
      remote = received;
      if (pc) capBitrate(pc);
      onStream(id, received);
      check();
    });
    try {
      if (inbound) call.answer(stream);
      if (!current()) return;
      pc = call.peerConnection;
      capBitrate(pc);
      pc.addEventListener("connectionstatechange", check);
      pc.addEventListener("iceconnectionstatechange", check);
      check();
    } catch {
      fail("Could not negotiate the call.");
    }
  }

  function incoming(call: MediaConnection) {
    const id = call.peer;
    if (disposed || id === myId) return close(call);
    const link = links.get(id);
    if (link) {
      if (link.call === call) return;
      // Crossed offers: both clients keep the lower id's outgoing call.
      if (myId < id && link.call && !link.call.open) return close(call);
      return attach(link, call, true);
    }
    // A legitimate new offer can beat our roster poll. Never send local
    // media to an unknown caller, even while waiting for first admission.
    if (pending.has(id) || pending.size >= ROOM_CAPACITY) return close(call);
    const timer = setTimeout(() => {
      pending.delete(id);
      close(call);
    }, SETUP_MS);
    pending.set(id, { call, timer });
    requestRoster();
  }

  function sync(peers: Member[]) {
    if (disposed) return;
    const ids = new Set(peers.map((p) => p.peerId));
    for (const [id, link] of links) {
      if (ids.has(id)) continue;
      links.delete(id);
      retire(link);
      report(id, link);
    }
    for (const { peerId: id, status } of peers) {
      if (id === myId) {
        notifyChange(status);
        continue;
      }
      const link: Link = links.get(id) ?? { status, failures: 0 };
      link.status = status;
      links.set(id, link);
      const offer = pending.get(id);
      if (offer) {
        pending.delete(id);
        clearTimeout(offer.timer);
        incoming(offer.call);
      } else if (!link.call && !link.retry && link.failures <= RETRIES_MS.length) {
        if (myId < id || link.failures) dial(id, link);
        else link.retry = setTimeout(() => dial(id, link), OFFER_WAIT_MS);
      }
    }
  }

  function repair() {
    const partial = Array.from(links.values()).some((link) => link.issue);
    for (const [id, link] of links) {
      if (partial && !link.issue) continue;
      retire(link);
      link.failures = 0;
      dial(id, link);
    }
  }

  function dispose() {
    disposed = true;
    clearTimeout(refreshTimer);
    clearTimeout(hintTimer);
    for (const { call, timer } of pending.values()) {
      clearTimeout(timer);
      close(call);
    }
    pending.clear();
    for (const [id, link] of links) {
      retire(link);
      report(id, link);
    }
    links.clear();
  }

  return { sync, incoming, repair, dispose };
}
