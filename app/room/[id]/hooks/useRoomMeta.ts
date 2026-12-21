import { useCallback, useEffect, useMemo, useState } from "react";
import { ANNOUNCE_TIMEOUT_MS } from "@/lib/constants";

export type RoomMeta = {
  name: string;
  subject: string;
  durationSec: number;
  startedAt: number;
  visibility: "public" | "private";
  institution: string; // "" when none
  peerCount?: number;
  capacity?: number;
};

const RETRY_DELAYS_MS = [1_000, 2_000];
const NETWORK_ERROR = "Couldn't reach the room. Check your connection and try again.";
const SERVER_ERROR = "The room service is temporarily unavailable. Try again in a moment.";

function isRoom(room: Partial<RoomMeta> | undefined): room is RoomMeta {
  return (
    typeof room?.name === "string" &&
    typeof room.subject === "string" &&
    typeof room.institution === "string" &&
    Number.isFinite(room.durationSec) &&
    Number.isFinite(room.startedAt) &&
    (room.visibility === "public" || room.visibility === "private")
  );
}

type Result = {
  request: { roomId?: string; retry: number };
  room: RoomMeta | null;
  roomError: string | null;
};

export function useRoomMeta(roomId: string | undefined): {
  room: RoomMeta | null;
  roomError: string | null;
  retryRoom: () => void;
} {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  // Never start the mesh for a new URL using the previous room's metadata,
  // even for the render before React cleans up the previous effect.
  const request = useMemo(() => ({ roomId, retry }), [roomId, retry]);

  useEffect(() => {
    const { roomId } = request;
    if (!roomId) return;
    const url = `/api/rooms/${encodeURIComponent(roomId)}`;
    let cancelled = false;
    let controller: AbortController;
    let timer: ReturnType<typeof setTimeout>;

    const fail = (roomError: string) => {
      if (!cancelled) setResult({ request, room: null, roomError });
    };

    async function load(attempt: number) {
      controller = new AbortController();
      timer = setTimeout(() => controller.abort(), ANNOUNCE_TIMEOUT_MS);
      let message = NETWORK_ERROR;
      let retryAfter = 0;
      try {
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (cancelled) return;
        if (res.status === 404) {
          return fail("This room has ended, or the code is wrong. Ask your crew for a fresh link.");
        }
        if (res.status === 429) {
          return fail("Too many requests from your network right now. Try again in a minute.");
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 408) {
          return fail("Unable to join this room. Check the invite link.");
        }
        message = SERVER_ERROR;
        if (res.ok) {
          const data = await res.json();
          if (cancelled) return;
          if (isRoom(data?.room)) {
            setResult({ request, room: data.room, roomError: null });
            return;
          }
        } else {
          retryAfter = Number(res.headers.get("Retry-After")) * 1000 || 0;
        }
      } catch {
        // Network failures, timeouts and malformed responses share the retry budget.
      } finally {
        clearTimeout(timer);
      }
      if (cancelled) return;
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined || retryAfter > 10_000) return fail(message);
      timer = setTimeout(() => load(attempt + 1), Math.max(delay, retryAfter));
    }

    void load(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  const current = result?.request === request ? result : null;
  const retryRoom = useCallback(() => setRetry((n) => n + 1), []);
  return {
    room: current?.room ?? null,
    roomError: current?.roomError ?? null,
    retryRoom,
  };
}
