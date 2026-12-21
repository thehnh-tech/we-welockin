import { useCallback, useEffect, useRef, useState } from "react";
import type PeerJS from "peerjs";
import { buildIceServers, buildPeerOptions, peerErrorMessage, relayConfig } from "@/lib/rtc-config";
import type { Peer as RosterEntry, PeerStatus } from "@/lib/store/types";
import { createMeshCalls } from "./meshCalls";
import { startPresence, type Refusal } from "./presence";

export type { RosterEntry, PeerStatus };
type Timer = ReturnType<typeof setTimeout>;

function updateEntry<T>(prev: Map<string, T>, id: string, value: T | null) {
  const next = new Map(prev);
  if (value === null) next.delete(id);
  else next.set(id, value);
  return next;
}

// Signaling, server admission and individual calls can fail independently.
// Losing the broker alone does not stop already negotiated media or presence.
export function usePeerMesh(opts: {
  roomId: string;
  pseudo: string | null;
  localStream: MediaStream | null;
  statusRef: React.RefObject<PeerStatus>;
  onRefused: (reason: Refusal) => void;
}) {
  const { roomId, pseudo, localStream, statusRef, onRefused } = opts;
  const [myPeerId, setMyPeerId] = useState<string | null>(null);
  const [streams, setStreams] = useState(new Map<string, MediaStream>());
  const [roster, setRoster] = useState<RosterEntry[]>([]);
  const [serverWarning, setServerWarning] = useState<string | null>(null);
  const [signalWarning, setSignalWarning] = useState<string | null>(null);
  const [issues, setIssues] = useState(new Map<string, string>());
  const [dismissed, setDismissed] = useState<string | null>(null);
  const controls = useRef<{
    refresh: () => void;
    repair: () => void;
    diagnostics: () => string;
  } | null>(null);

  useEffect(() => {
    if (!roomId || !pseudo || !localStream) return;
    const stream = localStream;
    const username = pseudo;
    let peer: PeerJS | undefined;
    let iceServers = buildIceServers();
    let relay: string = relayConfig();
    let calls: ReturnType<typeof createMeshCalls> | undefined;
    let presence: ReturnType<typeof startPresence> | undefined;
    let suspended = false;
    let brokerRetries = 0;
    let roomOnly = false;
    let generation = 0;
    let retryDelay = 1_000;
    let retryTimer: Timer | undefined;
    let deadline: Timer | undefined;

    function reset() {
      generation++;
      relay = relayConfig();
      iceServers = buildIceServers();
      roomOnly = false;
      brokerRetries = 0;
      clearTimeout(deadline);
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const old = peer;
      peer = undefined;
      presence?.dispose();
      presence = undefined;
      calls?.dispose();
      calls = undefined;
      old?.destroy();
      setMyPeerId(null);
      setRoster([]);
      setStreams(new Map());
      setIssues(new Map());
      setServerWarning(null);
      setSignalWarning(null);
      setDismissed(null);
    }

    function retry(message: string, newIdentity = false) {
      if (suspended) return;
      if (newIdentity) reset();
      else if (roomOnly) return;
      else if (presence && brokerRetries >= 2) return switchToRoom();
      setSignalWarning(message);
      if (retryTimer) return;
      clearTimeout(deadline);
      retryTimer = setTimeout(reconnect, retryDelay * (0.75 + Math.random() * 0.5));
      retryDelay = Math.min(retryDelay * 2, 30_000);
    }

    function switchToRoom() {
      if (suspended) return;
      clearTimeout(deadline);
      clearTimeout(retryTimer);
      retryTimer = undefined;
      setSignalWarning(null);
      roomOnly = true;
      if (presence) {
        // Existing media can survive a lost signaling socket.
        calls?.switchToRoomOnly();
        presence.refresh();
        return;
      }
      generation++;
      const old = peer;
      peer = undefined;
      old?.destroy();
      startSession("room-" + crypto.randomUUID());
    }

    function watchOpen() {
      clearTimeout(deadline);
      deadline = setTimeout(switchToRoom, 8_000);
    }

    function reconnect() {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (suspended) return;
      if (!peer || peer.destroyed || !presence) {
        reset();
        void init();
      } else if (peer.disconnected) {
        brokerRetries++;
        watchOpen();
        try {
          peer.reconnect();
        } catch {
          switchToRoom();
        }
      }
    }

    function startSession(id: string, client?: PeerJS) {
      const version = generation;
      let relayFailed = false;
      let retryFailedCalls = false;
      calls = createMeshCalls({
        myId: id,
        peer: client,
        iceServers,
        signal: (to, body) => {
          if (!presence || version !== generation) throw new Error("Session ended");
          return presence.signal(to, body);
        },
        stream,
        refresh: () => presence?.refresh(),
        onStream: (pid, remote) => {
          if (version === generation) setStreams((prev) => updateEntry(prev, pid, remote));
        },
        onIssue: (pid, message) => {
          if (version !== generation) return;
          if (!message) setDismissed(null);
          setIssues((prev) => updateEntry(prev, pid, message));
        },
      });
      presence = startPresence({
        peerId: id,
        roomId,
        username,
        status: () => {
          const status = statusRef.current;
          const fallback = calls?.fallbackStatus();
          return status && fallback?.length ? { ...status, fallback } : status;
        },
        onRelay: (servers) => {
          if (version !== generation) return;
          if (!servers) {
            relayFailed = true;
            relay = "temporary credentials unavailable";
            return;
          }
          // PeerJS 1.5.4 reads options.config for each new connection.
          // The native fallback shares this array. Existing calls keep
          // their negotiated route while credentials are renewed.
          const stun = iceServers.filter((s) => [s.urls].flat().every((u) => /^stuns?:/i.test(u)));
          iceServers.splice(0, iceServers.length, ...stun, ...servers);
          relay = "cloudflare";
          retryFailedCalls = relayFailed;
          relayFailed = false;
        },
        onRoster: (peers) => {
          retryDelay = 1_000;
          setServerWarning(null);
          setMyPeerId(id);
          setRoster(peers);
          calls?.sync(peers);
          if (retryFailedCalls) {
            retryFailedCalls = false;
            calls?.repair(true);
          }
        },
        onWarning: setServerWarning,
        onRefused: (reason) => {
          suspend();
          onRefused(reason);
        },
        onTaken: () => retry("Your seat needs a new connection. Rejoining…", true),
      });
    }

    async function init() {
      const version = generation;
      watchOpen();
      let client: PeerJS;
      try {
        const { default: Peer, util } = await import("peerjs");
        if (suspended || version !== generation) return;
        iceServers = buildIceServers(util.defaultConfig.iceServers);
        client = new Peer(buildPeerOptions(iceServers));
      } catch {
        if (version === generation) switchToRoom();
        return;
      }
      peer = client;
      client.on("open", (id) => {
        if (client !== peer || roomOnly) return;
        brokerRetries = 0;
        clearTimeout(deadline);
        clearTimeout(retryTimer);
        retryTimer = undefined;
        setSignalWarning(null);
        setDismissed(null);
        if (presence) {
          calls?.brokerReopened();
          presence.refresh();
          return;
        }

        startSession(id, client);
      });
      client.on("call", (call) => {
        if (client !== peer || !calls) call.close();
        else calls.incoming(call);
      });
      client.on("disconnected", () => {
        if (client === peer) retry("Lost contact with the call service. Reconnecting…");
      });
      client.on("error", ({ type, message: detail }) => {
        if (client !== peer || roomOnly) return;
        // Per-call failures are handled by the call manager. PeerJS may
        // destroy itself after a fatal error, even before the first open.
        if (type === "peer-unavailable") {
          calls?.unavailable(detail);
          return;
        }
        if (type === "webrtc") return;
        const message = peerErrorMessage(type) ?? "The call service is unavailable. Retrying…";
        if (type === "browser-incompatible") {
          reset();
          setSignalWarning(message);
        } else if (!presence || type === "invalid-key" || type === "ssl-unavailable") {
          switchToRoom();
        } else {
          retry(message, type === "unavailable-id");
        }
      });
    }

    const refresh = () => presence?.refresh();
    function resume() {
      if (suspended) return;
      calls?.repair(true);
      if (!roomOnly && (retryTimer || peer?.disconnected || peer?.destroyed)) reconnect();
      else refresh();
    }
    function suspend() {
      if (suspended) return;
      suspended = true;
      reset();
    }
    function restore(event: PageTransitionEvent) {
      if (!event.persisted || !suspended) return;
      suspended = false;
      void init();
    }

    controls.current = {
      refresh,
      diagnostics: () => [`Relay config · ${relay}`, ...(calls?.diagnostics() ?? [])].join("\n"),
      repair: () => {
        setDismissed(null);
        if (!presence || (!roomOnly && peer?.disconnected)) reconnect();
        else {
          refresh();
          calls?.repair();
        }
      },
    };
    window.addEventListener("online", resume);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    void init();
    return () => {
      controls.current = null;
      window.removeEventListener("online", resume);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      suspend();
    };
  }, [roomId, pseudo, localStream, statusRef, onRefused]);

  const diagnostics = useCallback(() => controls.current?.diagnostics() ?? "", []);
  const affected = roster.find((p) => issues.has(p.peerId));
  const warning = signalWarning ??
    (affected ? `${affected.username} — ${issues.get(affected.peerId)}` : null);

  return {
    connected: !!myPeerId && !serverWarning,
    myPeerId,
    remotes: streams,
    roster,
    // Server retries follow their own schedule. A manual redial here
    // would break healthy calls without fixing a throttled heartbeat.
    banner: serverWarning ?? (warning === dismissed ? null : warning),
    canRepair: !serverWarning,
    dismissWarning: () => setDismissed(warning),
    repair: () => controls.current?.repair(),
    diagnostics,
    refreshStatus: () => controls.current?.refresh(),
  };
}
