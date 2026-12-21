import { useEffect, useRef, useState } from "react";
import type PeerJS from "peerjs";
import { buildPeerOptions, peerErrorMessage } from "@/lib/rtc-config";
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
  const controls = useRef<{ refresh: () => void; repair: () => void } | null>(null);

  useEffect(() => {
    if (!roomId || !pseudo || !localStream) return;
    const stream = localStream;
    const username = pseudo;
    let peer: PeerJS | undefined;
    let calls: ReturnType<typeof createMeshCalls> | undefined;
    let presence: ReturnType<typeof startPresence> | undefined;
    let suspended = false;
    let generation = 0;
    let retryDelay = 1_000;
    let retryTimer: Timer | undefined;
    let deadline: Timer | undefined;

    function reset() {
      generation++;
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
      setSignalWarning(message);
      if (retryTimer) return;
      clearTimeout(deadline);
      retryTimer = setTimeout(reconnect, retryDelay * (0.75 + Math.random() * 0.5));
      retryDelay = Math.min(retryDelay * 2, 30_000);
    }

    function watchOpen() {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        retry("The call service isn't responding. Reconnecting…", true);
      }, 15_000);
    }

    function reconnect() {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (suspended) return;
      if (!peer || peer.destroyed || !presence) {
        reset();
        void init();
      } else if (peer.disconnected) {
        watchOpen();
        try {
          peer.reconnect();
        } catch {
          retry("Reconnecting to the call service…", true);
        }
      }
    }

    async function init() {
      const version = generation;
      watchOpen();
      let client: PeerJS;
      try {
        const { default: Peer } = await import("peerjs");
        if (suspended || version !== generation) return;
        client = new Peer(buildPeerOptions());
      } catch {
        if (version === generation) retry("Couldn't start video calls. Retrying…", true);
        return;
      }
      peer = client;
      client.on("open", (id) => {
        if (client !== peer) return;
        clearTimeout(deadline);
        clearTimeout(retryTimer);
        retryTimer = undefined;
        setSignalWarning(null);
        setDismissed(null);
        if (presence) {
          presence.refresh();
          return;
        }

        calls = createMeshCalls({
          myId: id,
          peer: client,
          stream,
          refresh: () => presence?.refresh(),
          onStream: (pid, remote) => {
            if (client === peer) setStreams((prev) => updateEntry(prev, pid, remote));
          },
          onIssue: (pid, message) => {
            if (client !== peer) return;
            if (!message) setDismissed(null);
            setIssues((prev) => updateEntry(prev, pid, message));
          },
        });
        presence = startPresence({
          peerId: id,
          roomId,
          username,
          status: () => statusRef.current,
          onRoster: (peers) => {
            retryDelay = 1_000;
            setServerWarning(null);
            setMyPeerId(id);
            setRoster(peers);
            calls?.sync(peers);
          },
          onWarning: setServerWarning,
          onRefused: (reason) => {
            suspend();
            onRefused(reason);
          },
          onTaken: () => retry("Your seat needs a new connection. Rejoining…", true),
        });
      });
      client.on("call", (call) => {
        if (client !== peer || !calls) call.close();
        else calls.incoming(call);
      });
      client.on("disconnected", () => {
        if (client === peer) retry("Lost contact with the call service. Reconnecting…");
      });
      client.on("error", ({ type }) => {
        if (client !== peer) return;
        // Per-call failures are handled by the call manager. PeerJS may
        // destroy itself after a fatal error, even before the first open.
        if (type === "peer-unavailable" || type === "webrtc") return;
        const message = peerErrorMessage(type) ?? "The call service is unavailable. Retrying…";
        if (type === "browser-incompatible" || type === "invalid-key" || type === "ssl-unavailable") {
          reset();
          setSignalWarning(message);
          return;
        }
        retry(message, type === "unavailable-id" || !presence);
      });
    }

    const refresh = () => presence?.refresh();
    function resume() {
      if (suspended) return;
      if (retryTimer || peer?.disconnected || peer?.destroyed) reconnect();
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
      repair: () => {
        setDismissed(null);
        if (!peer || peer.destroyed || peer.disconnected) reconnect();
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
    refreshStatus: () => controls.current?.refresh(),
  };
}
