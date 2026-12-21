import {
  ANNOUNCE_TIMEOUT_MS,
  HEARTBEAT_BACKOFF_MAX_MS,
  HEARTBEAT_MS,
  JOIN_BURST_DELAYS_MS,
} from "@/lib/constants";
import type { RoomSignal, RoomSignalRequest } from "./roomCall";
import type { Peer, PeerStatus } from "@/lib/store/types";

export type Refusal = "verification" | "full" | "ended" | "invalid";

type Options = {
  roomId: string;
  peerId: string;
  username: string;
  status: () => PeerStatus | null;
  onRoster: (peers: Peer[]) => void;
  onWarning: (message: string) => void;
  onRefused: (reason: Refusal) => void;
  onTaken: () => void;
};

// One instance per PeerJS identity. A status change or incoming call during
// an announce queues one follow-up, never a second chain of heartbeats.
export function startPresence(opts: Options) {
  const { peerId, username } = opts;
  const url = `/api/rooms/${encodeURIComponent(opts.roomId)}/peers`;
  const headers = { "Content-Type": "application/json" };
  let token: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let busy = false;
  let pending = false;
  let backoff = 0;
  const burst = [...JOIN_BURST_DELAYS_MS];

  function leave(proof: string) {
    void fetch(url, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ peerId, peerToken: proof }),
      keepalive: true,
    }).catch(() => {}); // hard exits and network outages fall back to the seat TTL
  }

  function dispose() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (token) leave(token);
  }

  function refuse(reason: Refusal) {
    dispose();
    opts.onRefused(reason);
  }

  async function announce() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ANNOUNCE_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ peerId, peerToken: token, username, status: opts.status() }),
        signal: controller.signal,
      });
      if (res.status === 429 && !stopped) {
        // Honor the server's cooldown even when the join limit exceeds a
        // heartbeat window. Manual repairs and changes of status must wait.
        const retry = Number(res.headers.get("Retry-After")) * 1000;
        backoff = Math.max(
          Math.min(backoff * 2 || HEARTBEAT_MS, HEARTBEAT_BACKOFF_MAX_MS),
          Number.isFinite(retry) ? retry : 0
        );
        opts.onWarning("Too many requests on this network. We'll retry automatically.");
        return;
      }
      const data = await res.json().catch(() => null);
      if (stopped) {
        // This POST may have landed AFTER the keepalive DELETE, or have
        // been our first announcement (we did not yet have a proof).
        if (res.ok && typeof data?.peerToken === "string") leave(data.peerToken);
        return;
      }
      if (res.status === 403 && data?.error === "verification_required") {
        return refuse("verification");
      }
      if (res.status === 404) return refuse("ended");
      if (res.status === 409 && data?.error === "room_full") return refuse("full");
      if (res.status === 409 && data?.error === "peer_taken") {
        dispose();
        opts.onTaken();
        return;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 408) {
        return refuse("invalid");
      }
      if (!res.ok || !Array.isArray(data?.peers) ||
          !data.peers.some((p: Peer) => p?.peerId === peerId) ||
          typeof data.peerToken !== "string" || !data.peerToken) {
        backoff = Math.min(backoff * 2 || 2_000, HEARTBEAT_MS);
        opts.onWarning("The room server couldn't confirm your seat. Retrying…");
        return;
      }
      token = data.peerToken;
      backoff = 0;
      opts.onRoster(data.peers);
    } catch {
      if (stopped) return;
      backoff = Math.min(backoff * 2 || 2_000, HEARTBEAT_MS);
      opts.onWarning(controller.signal.aborted
        ? "The room server is taking too long to respond. Retrying…"
        : "Can't reach the room server. Check your connection. Retrying…");
    } finally {
      clearTimeout(timeout);
    }
  }

  async function beat() {
    busy = true;
    pending = false;
    await announce();
    busy = false;
    if (stopped) return;
    const delay = backoff
      ? backoff + Math.random() * 500
      : pending ? 250 : burst.shift() ?? HEARTBEAT_MS;
    timer = setTimeout(beat, delay);
  }

  function refresh() {
    if (stopped || backoff) return;
    if (busy) {
      pending = true;
      return;
    }
    clearTimeout(timer);
    void beat();
  }

  // Only an admitted participant can exchange fallback SDP, and only
  // with another member of this room. Keep the proof out of the URL.
  async function signal(to: string, body: RoomSignalRequest): Promise<RoomSignal | null> {
    if (stopped || !token) throw new Error("Room session ended");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ANNOUNCE_TIMEOUT_MS);
    try {
      const response = await fetch(`/api/rooms/${encodeURIComponent(opts.roomId)}/signal`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, peerId, peerToken: token, to }),
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok || stopped) throw new Error("Room signaling unavailable");
      const result = await response.json();
      return result.signal ?? null;
    } finally {
      clearTimeout(timeout);
    }
  }

  refresh();
  return { refresh, dispose, signal };
}
