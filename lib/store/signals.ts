import { getDb } from "@/lib/db/mongo";
import { activeBackendName } from "./index";
import { redis } from "./redis";
import type { Peer } from "./types";

export type Signal = { type: "offer" | "answer"; id: string; sdp: string };
type Seat = Pick<Peer, "peerId" | "joinedAt">;
type Slot = { fromJoinedAt: number; toJoinedAt: number; signal: Signal };
type Document = Slot & { _id: string; expiresAt: Date };
type LocalSlot = Slot & { expiresAt: number; timer: NodeJS.Timeout };

const TTL_SECONDS = 60;
const local = new Map<string, LocalSlot>();
let indexReady: Promise<string> | undefined;

// This collection holds short-lived SDP (which can include IP addresses).
// Require the TTL index before storing anything, and also check expiry on
// read because MongoDB's background TTL sweep can run a minute late.
async function collection() {
  const db = await getDb();
  const signals = db.collection<Document>("room_signals");
  indexReady ??= signals.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    .catch((error) => {
      indexReady = undefined;
      throw error;
    });
  await indexReady;
  return signals;
}

// A timed-out POST can finish on another instance after the next negotiation
// has already started. Keep one slot per direction and attempt, so retries of
// the same write reuse the slot and old attempts expire independently.
function key(room: string, from: Seat, to: Seat, attempt: string) {
  return `wlis:signal:${room}:${from.peerId}:${to.peerId}:${attempt}`;
}

export async function putSignal(room: string, from: Seat, to: Seat, signal: Signal) {
  const id = key(room, from, to, signal.id);
  const slot = { fromJoinedAt: from.joinedAt, toJoinedAt: to.joinedAt, signal };
  const expiresAt = Date.now() + TTL_SECONDS * 1000;
  switch (activeBackendName()) {
    case "redis":
      await redis().set(id, slot, { ex: TTL_SECONDS });
      return;
    case "mongo":
      await (await collection()).updateOne(
        { _id: id },
        { $set: { ...slot, expiresAt: new Date(expiresAt) } },
        { upsert: true }
      );
      return;
    case "memory": {
      clearTimeout(local.get(id)?.timer);
      const timer = setTimeout(() => local.delete(id), TTL_SECONDS * 1000);
      timer.unref();
      local.set(id, { ...slot, expiresAt, timer });
    }
  }
}

export async function getSignal(
  room: string,
  from: Seat,
  to: Seat,
  attempt: string
): Promise<Signal | null> {
  const id = key(room, from, to, attempt);
  let slot: Slot | null;
  switch (activeBackendName()) {
    case "redis":
      slot = await redis().get<Slot>(id);
      break;
    case "mongo":
      slot = await (await collection()).findOne({
        _id: id,
        expiresAt: { $gt: new Date() },
      });
      break;
    case "memory": {
      const entry = local.get(id);
      slot = entry && entry.expiresAt > Date.now() ? entry : null;
      break;
    }
  }
  // A new occupant of a previously released peer id must not receive a
  // previous occupant's negotiation, even within the one-minute window.
  if (!slot || slot.fromJoinedAt !== from.joinedAt || slot.toJoinedAt !== to.joinedAt) {
    return null;
  }
  return slot.signal;
}
