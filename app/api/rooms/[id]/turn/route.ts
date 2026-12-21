import { NextRequest, NextResponse } from "next/server";
import { rateLimited, readJsonBody } from "@/lib/http";
import { allowTurn, listPeers } from "@/lib/store";
import { PEER_ID, sanitizeRoomId } from "@/lib/store/sanitize";
import { managedTurnEnabled, managedTurnServers } from "@/lib/turn";
import { verifyPeerToken } from "@/lib/verify/peerToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const unavailable = () =>
  NextResponse.json({ error: "turn_unavailable" }, { status: 503 });

async function issue(req: NextRequest, id: string) {
  if (!managedTurnEnabled()) {
    return NextResponse.json({ error: "turn_disabled" }, { status: 404 });
  }
  const roomId = sanitizeRoomId(id);
  if (!roomId || roomId !== id.toLowerCase()) {
    return NextResponse.json({ error: "invalid_room" }, { status: 400 });
  }
  const body = await readJsonBody<{ peerId?: unknown; peerToken?: unknown }>(req, 1024);
  if (!body.ok) return body.response;
  const { peerId, peerToken } = body.value;
  if (
    typeof peerId !== "string" || !PEER_ID.test(peerId) ||
    typeof peerToken !== "string" || !verifyPeerToken(roomId, peerId, peerToken)
  ) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!(await allowTurn(roomId, peerId))) return rateLimited(60);
  // The signing proof can outlive membership. Require a live seat, without
  // making a relay request count as a heartbeat.
  const peers = await listPeers(roomId);
  if (!peers.some((p) => p.peerId === peerId)) {
    return NextResponse.json({ error: "peer_absent" }, { status: 409 });
  }
  const iceServers = await managedTurnServers();
  if (!iceServers.length) return unavailable();
  return NextResponse.json({ iceServers });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const response = await issue(req, id).catch(unavailable);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
