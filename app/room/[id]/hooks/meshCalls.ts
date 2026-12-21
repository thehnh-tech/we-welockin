import type PeerJS from "peerjs";
import type { MediaConnection } from "peerjs";
import { VIDEO_MAX_BITRATE } from "@/lib/constants";
import { ROOM_CAPACITY } from "@/lib/store/sanitize";
import type { PeerStatus } from "@/lib/store/types";
import { startRoomCall, type RoomSignal, type RoomSignalRequest } from "./roomCall";

type Status = Pick<PeerStatus, "muted" | "deep" | "camOff" | "fallback"> & { away?: boolean };
type Member = { peerId: string; status: Status };
type Timer = ReturnType<typeof setTimeout>;
type Link = {
  status: Status;
  failures: number;
  retry?: Timer;
  call?: MediaConnection;
  outgoing?: boolean;
  nonce?: string;
  remoteNonce?: string;
  roomCallId?: string;
  roomRetries?: number;
  wait?: Timer;
  detach?: () => void;
  issue?: string;
  inspect?: () => string;
  lastAttempt?: string;
  received?: string;
};

// The lower id normally calls first. A newcomer with the higher id can
// otherwise wait a full heartbeat before the existing member discovers it.
const OFFER_WAIT_MS = 2_500;
const STATUS_HINT = "wl:media-changed";
const SETUP_MS = 18_000;
const GRACE_MS = 6_000;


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
    if (counts.size) {
      link.received = `Received packets · audio ${counts.get("audio") ?? 0} · video ${counts.get("video") ?? 0}`;
    }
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
  peer?: PeerJS;
  iceServers: RTCIceServer[];
  signal: (to: string, body: RoomSignalRequest) => Promise<RoomSignal | null>;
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
  let roomOnly = !peer;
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
    clearTimeout(link.wait);
    clearTimeout(link.retry);
    link.retry = undefined;
    const call = link.call;
    link.call = undefined;
    if (link.inspect) link.lastAttempt = link.inspect();
    link.inspect = undefined;
    link.detach?.();
    link.detach = undefined;
    if (call) close(call);
  }

  // Negotiate a per-pair switch through authenticated presence. Both
  // participants contribute a fresh nonce so an old offer can never be
  // mistaken for the current attempt, even on simultaneous retries.
  function fallbackStatus() {
    const requests: NonNullable<PeerStatus["fallback"]> = [];
    for (const [peerId, link] of links) {
      if (link.nonce) requests.push({ peerId, nonce: link.nonce });
    }
    return requests;
  }

  function requestRoomCall(id: string, link: Link) {
    retire(link);
    link.nonce = crypto.randomUUID();
    link.roomCallId = undefined;
    report(id, link, "Switching to room signaling…");
    requestRoster();
    if (link.remoteNonce) {
      connectRoom(id, link);
      return;
    }
    // Look for the other side's acknowledgement before the next normal
    // 10s heartbeat. Requests for multiple simultaneous links coalesce.
    const delays = [2_000, 4_000, 10_000];
    function waitForPeer() {
      const delay = delays.shift();
      if (!delay) {
        report(id, link, "Waiting for the other participant. Ask them to reopen the room.");
        return;
      }
      link.wait = setTimeout(() => {
        if (link.remoteNonce) return;
        requestRoster();
        waitForPeer();
      }, delay);
    }
    waitForPeer();
  }

  function connectRoom(id: string, link: Link) {
    if (!link.nonce || !link.remoteNonce) return;
    const [first, second] = myId < id
      ? [link.nonce, link.remoteNonce]
      : [link.remoteNonce, link.nonce];
    const attempt = first.slice(0, 18) + second.slice(18);
    if (link.roomCallId === attempt) return;
    link.roomCallId = attempt;
    attach(id, link);
  }

  function unavailable(message: string) {
    // PeerJS 1.5.4 EXPIRE only carries a destination, not a connection id.
    // A stale expiry must not kill an answer, inbound call or live stream.
    const id = /^Could not connect to peer ([\w-]+)$/.exec(message)?.[1];
    const link = id && links.get(id);
    if (!link || !link.outgoing || !link.call || link.call.open) return;
    requestRoster();
    retry(id, link, "The call service couldn't reach this participant.");
  }

  function brokerReopened() {
    // PeerJS cannot replay a pre-disconnect offer. Wait for the refreshed
    // roster before redialing, and leave established calls alone.
    for (const link of links.values()) {
      if (link.outgoing && link.call && !link.call.open) retire(link);
    }
  }

  function switchToRoomOnly() {
    roomOnly = true;
    for (const [id, link] of links) {
      if (!link.nonce && !link.call?.open) requestRoomCall(id, link);
    }
  }

  function retry(id: string, link: Link, reason: string) {
    retire(link);
    if (link.nonce) {
      // Stop after one coordinated retry. Retrying forever cannot fix
      // blocked UDP/TCP routes or unavailable TURN credentials.
      if (!link.roomRetries) {
        link.roomRetries = 1;
        report(id, link, reason + " Retrying…");
        link.retry = setTimeout(() => requestRoomCall(id, link), 2_000);
      } else {
        report(id, link, reason + " Check your network and try reconnecting.");
      }
      return;
    }
    if (roomOnly || link.failures >= 1) return requestRoomCall(id, link);
    link.failures++;
    report(id, link, reason + " Reconnecting…");
    // The receiver must also recover when only its inbound path breaks.
    // Give the normal caller first chance to redial, then take over.
    link.retry = setTimeout(() => dial(id, link), myId < id ? 1_000 : 3_000);
  }

  function dial(id: string, link: Link) {
    link.retry = undefined;
    if (disposed || links.get(id) !== link || link.call) return;
    if (roomOnly || !peer || id.startsWith("room-")) return requestRoomCall(id, link);
    if (!peer.open || peer.disconnected || peer.destroyed) return; // sync resumes on open
    try {
      const call = peer.call(id, stream);
      if (call) return attach(id, link, call);
    } catch {
      // A synchronous offer failure must not abort the rest of the roster.
    }
    retry(id, link, "Could not start a call.");
  }

  function attach(id: string, link: Link, call?: MediaConnection, inbound = false) {
    retire(link);
    link.call = call;
    link.outgoing = !!call && !inbound;
    let live = true;
    const current = () => live && !disposed;
    let roomCall: ReturnType<typeof startRoomCall> | undefined;
    const fail = (message: string) => {
      if (current()) retry(id, link, message);
    };
    let remote: MediaStream | undefined;
    let shown: MediaStream | undefined;
    let pc: RTCPeerConnection | undefined;
    let grace: Timer | undefined;
    let stable: Timer | undefined;
    let stopStats: (() => void) | undefined;
    let relayAvailable = false;
    let turnError: number | undefined;
    link.received = undefined;
    link.lastAttempt = undefined;
    const candidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate?.type === "relay") relayAvailable = true;
    };
    const candidateError = (event: RTCPeerConnectionIceErrorEvent) => {
      if (/^turns?:/i.test(event.url) && Number.isInteger(event.errorCode)) {
        turnError = event.errorCode;
      }
    };
    const localRelay = () => relayAvailable || !!pc?.localDescription?.sdp.includes(" typ relay ");
    const remoteRelay = () => !!pc?.remoteDescription?.sdp.includes(" typ relay ");
    // Only fixed labels, browser states, numeric error codes and counters
    // belong here. Never copy SDP, candidates, server URLs or peer ids.
    link.inspect = () => {
      const mode = call ? "PeerJS" : "Room";
      const sdp = [pc?.localDescription?.type, pc?.remoteDescription?.type].filter(Boolean);
      const relay = [localRelay() && "local", remoteRelay() && "remote"].filter(Boolean);
      const error = !localRelay() && turnError ? ` (${turnError})` : "";
      return [
        mode, sdp.join(" + ") || "setting up", `ICE ${pc?.iceConnectionState ?? "new"}`,
        `TURN ${relay.join(" + ") || "none seen"}${error}`, link.received,
      ].filter(Boolean).join(" · ");
    };
    const routeIssue = () => localRelay() || remoteRelay()
      ? "The media connection failed even with a relay available."
      : "No direct connection or TURN relay was available.";
    const deadline = setTimeout(() => {
      fail(call ? "The call did not connect." : routeIssue());
    }, call ? SETUP_MS : 40_000);
    const check = () => {
      if (!current() || !pc) return;
      const states = [pc.connectionState, pc.iceConnectionState];
      if (states.includes("failed") || states.includes("closed")) {
        fail(call ? "The media connection failed." : routeIssue());
      } else if (states.includes("disconnected")) {
        grace ??= setTimeout(() => fail("The media connection dropped."), GRACE_MS);
      } else if (remote && (states.includes("connected") || states.includes("completed"))) {
        clearTimeout(deadline);
        clearTimeout(grace);
        grace = undefined;
        if (shown !== remote) {
          shown = remote;
          onStream(id, remote);
        }
        report(id, link);
        // Repeatedly connecting without any RTP must still exhaust retries.
        stable ??= setTimeout(() => {
          link.failures = 0;
          link.roomRetries = 0;
        }, 35_000);
        stopStats ??= monitorRtp(pc, link, () => remote?.getTracks() ?? [], fail);
      }
    };
    let channel: RTCDataChannel | undefined;
    call?.on("willCloseOnRemote", () => {
      if (!current()) return;
      channel = call.dataChannel;
      channel?.addEventListener("message", handleHint);
    });
    link.detach = () => {
      live = false;
      channel?.removeEventListener("message", handleHint);
      clearTimeout(deadline);
      clearTimeout(grace);
      clearTimeout(stable);
      stopStats?.();
      pc?.removeEventListener("icecandidate", candidate);
      pc?.removeEventListener("icecandidateerror", candidateError);
      pc?.removeEventListener("connectionstatechange", check);
      pc?.removeEventListener("iceconnectionstatechange", check);
      roomCall?.close();
      if (shown) onStream(id, null);
    };
    call?.on("error", () => fail("The media connection failed."));
    call?.on("close", () => {
      if (!current()) return;
      retire(link);
      // Closing a tab is normal. Allow a fresh roster to remove the member
      // before showing a warning or trying to connect to a departed peer.
      requestRoster();
      link.retry = setTimeout(() => retry(id, link, "The call closed."), 2_500);
    });
    const receive = (received: MediaStream) => {
      if (!current() || !received) return;
      remote = received;
      if (pc) capBitrate(pc);
      check();
    };
    try {
      if (call) {
        call.on("stream", receive);
        if (inbound) call.answer(stream);
        if (!current()) return;
        pc = call.peerConnection;
      } else {
        roomCall = startRoomCall({
          myId, remoteId: id, id: link.roomCallId!, stream,
          iceServers: opts.iceServers,
          signal: (body) => opts.signal(id, body),
          onStream: receive,
          onFailure: fail,
        });
        pc = roomCall.pc;
      }
      capBitrate(pc);
      pc.addEventListener("icecandidate", candidate);
      pc.addEventListener("icecandidateerror", candidateError);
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
      if (link.remoteNonce || roomOnly) return close(call);
      // Older tabs cannot negotiate the fallback, but can still call us.
      link.nonce = undefined;
      // Crossed offers: both clients keep the lower id's outgoing call.
      if (myId < id && link.call && !link.call.open) return close(call);
      return attach(id, link, call, true);
    }
    // A legitimate new offer can beat our roster poll. Never send local
    // media to an unknown caller, even while waiting for first admission.
    const previous = pending.get(id);
    if (previous) {
      if (previous.call === call) return;
      clearTimeout(previous.timer);
      close(previous.call);
    } else if (pending.size >= ROOM_CAPACITY) return close(call);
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
      }
      link.remoteNonce = status.fallback?.find((entry) => entry.peerId === myId)?.nonce;
      if (link.remoteNonce || link.nonce || id.startsWith("room-") || (roomOnly && !link.call?.open)) {
        if (offer) close(offer.call);
        if (!link.nonce) requestRoomCall(id, link);
        else connectRoom(id, link);
      } else if (offer) {
        incoming(offer.call);
      } else if (!link.call && !link.retry) {
        if (myId < id || link.failures) dial(id, link);
        else link.retry = setTimeout(() => dial(id, link), OFFER_WAIT_MS);
      }
    }
  }

  function repair(failedOnly = false) {
    const partial = Array.from(links.values()).some((link) => link.issue);
    for (const [id, link] of links) {
      // Network restoration or a recovered credential service should
      // restart exhausted links without interrupting calls still negotiating.
      if (failedOnly && (!link.issue || link.detach || link.retry)) continue;
      if (partial && !link.issue) continue;
      retire(link);
      link.failures = 0;
      link.roomRetries = 0;
      if (link.remoteNonce || roomOnly) {
        requestRoomCall(id, link);
      } else {
        // A participant on an older deployment may only speak PeerJS.
        link.nonce = undefined;
        dial(id, link);
      }
    }
  }

  function diagnostics() {
    return Array.from(links.values(), (link, index) => {
      const state = link.inspect?.() ?? link.lastAttempt ?? "Waiting for a call";
      return [`Call ${index + 1} · ${state}`, link.issue].filter(Boolean).join("\n");
    });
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

  return {
    sync, incoming, repair, diagnostics, dispose, unavailable, fallbackStatus, switchToRoomOnly, brokerReopened,
  };
}
