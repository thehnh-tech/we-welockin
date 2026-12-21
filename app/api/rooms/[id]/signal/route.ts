import { NextRequest, NextResponse } from "next/server";
import { rateLimited, readJsonBody } from "@/lib/http";
import { activeBackendName, allowSignal, listPeers } from "@/lib/store";
import { ATTEMPT_ID, PEER_ID, sanitizeRoomId } from "@/lib/store/sanitize";
import { getSignal, putSignal } from "@/lib/store/signals";
import { verifyPeerToken } from "@/lib/verify/peerToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const invalid = () => NextResponse.json({ error: "invalid_signal" }, { status: 400 });

async function exchange(req: NextRequest, roomId: string) {
  if (!roomId) return invalid();
  const body = await readJsonBody<Record<string, unknown>>(req, 64 * 1024);
  if (!body.ok) return body.response;
  const { peerId, peerToken, to, type, id, sdp } = body.value;
  if (
    typeof peerId !== "string" || !PEER_ID.test(peerId) ||
    typeof to !== "string" || !PEER_ID.test(to) || to === peerId ||
    (type !== "offer" && type !== "answer" && type !== "poll")
  ) return invalid();
  if (typeof peerToken !== "string" || !verifyPeerToken(roomId, peerId, peerToken)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!(await allowSignal(roomId, peerId))) return rateLimited(10);

  // A valid proof can outlive a seat. Only exchange SDP between two current
  // members, without ever refreshing their presence through this endpoint.
  const peers = await listPeers(roomId);
  const caller = peers.find((p) => p.peerId === peerId);
  const other = peers.find((p) => p.peerId === to);
  if (!caller || !other) {
    return NextResponse.json({ error: "peer_absent" }, { status: 409 });
  }
  if (type === "poll") {
    const signal = await getSignal(roomId, other, caller);
    return NextResponse.json({ signal });
  }
  if (
    typeof id !== "string" || !ATTEMPT_ID.test(id) ||
    typeof sdp !== "string" || !sdp.trim()
  ) return invalid();
  await putSignal(roomId, caller, other, { type, id, sdp });
  return NextResponse.json({ ok: true });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const response = await exchange(req, sanitizeRoomId(id)).catch(() => {
    // A driver exception could contain the full SDP or credentials.
    console.error("[rooms] signaling unavailable", { backend: activeBackendName() });
    return NextResponse.json(
      { error: "room_service_unavailable" },
      { status: 503, headers: { "Retry-After": "2" } }
    );
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}
