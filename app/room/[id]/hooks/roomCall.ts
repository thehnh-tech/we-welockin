export type RoomSignal = { id: string; type: "offer" | "answer"; sdp: string };
export type RoomSignalRequest = {
  type: "offer" | "answer" | "poll";
  id: string;
  sdp?: string;
};

export class SignalResponseError extends Error {
  constructor(readonly status: number) {
    super("Room signaling unavailable");
  }
}

type Options = {
  myId: string;
  remoteId: string;
  id: string;
  stream: MediaStream;
  iceServers: RTCIceServer[];
  signal: (body: RoomSignalRequest) => Promise<RoomSignal | null>;
  onStream: (stream: MediaStream) => void;
  onFailure: (message: string) => void;
};

const POLL_MS = 2_000;
const GATHER_MS = 8_000;
const NEGOTIATION_MS = 30_000;

// The room server carries only signaling. Each side writes a single SDP
// including ICE candidates, then media flows over the peer connection.
export function startRoomCall(opts: Options) {
  const { myId, remoteId, id, stream, iceServers, signal } = opts;
  const pc = new RTCPeerConnection({ iceServers });
  const caller = myId < remoteId;
  let closed = false;
  let finishWait: (() => void) | undefined;
  let streamless: MediaStream | undefined;
  let publishedCandidates = false;
  const deadline = setTimeout(
    () => fail("The room server could not complete the call setup in time."),
    NEGOTIATION_MS
  );

  function receive(event: RTCTrackEvent) {
    if (closed) return;
    if (event.streams[0]) {
      opts.onStream(event.streams[0]);
    } else {
      streamless ??= new MediaStream();
      streamless.addTrack(event.track);
      opts.onStream(streamless);
    }
  }
  pc.addEventListener("track", receive);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    finishWait?.();
    pc.removeEventListener("track", receive);
    pc.close();
  }

  function fail(message: string) {
    if (closed) return;
    close();
    opts.onFailure(message);
  }

  // The negotiation is sequential. At most one wait can be pending and a
  // cancellation releases it immediately, including its ICE listener.
  function wait(ms: number, gathering = false) {
    return new Promise<void>((resolve) => {
      const complete = () => {
        if (pc.iceGatheringState === "complete") finish();
      };
      function finish() {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", complete);
        finishWait = undefined;
        resolve();
      }
      const timer = setTimeout(finish, ms);
      finishWait = finish;
      if (gathering) {
        pc.addEventListener("icegatheringstatechange", complete);
        complete();
      }
    });
  }

  async function exchange(body: RoomSignalRequest) {
    // Retrying a write reuses the same description and attempt id.
    for (let attempt = 0; !closed; attempt++) {
      try {
        return await signal(body);
      } catch (error) {
        if (closed) break;
        if (attempt >= 2) {
          const status = error instanceof SignalResponseError ? ` (HTTP ${error.status})` : "";
          fail(`Could not exchange call details with the room server${status}.`);
          break;
        }
        await wait(POLL_MS);
      }
    }
    return null;
  }

  async function publish(type: RoomSignal["type"]) {
    const description = type === "offer" ? await pc.createOffer() : await pc.createAnswer();
    if (closed) return;
    await pc.setLocalDescription(description);
    if (closed) return;
    // The SDP returned by createOffer/createAnswer predates ICE gathering.
    // Use the updated local description even if a STUN server never replies.
    await wait(GATHER_MS, true);
    if (closed) return;
    const sdp = pc.localDescription?.sdp;
    if (!sdp) return fail("Your browser could not prepare the media connection.");
    publishedCandidates = /^a=candidate:/m.test(sdp);
    await exchange({ type, id, sdp });
  }

  async function negotiate() {
    if (closed) return;
    for (const track of stream.getTracks()) pc.addTrack(track, stream);
    if (caller) await publish("offer");
    const type = caller ? "answer" : "offer";
    while (!closed) {
      const remote = await exchange({ type: "poll", id });
      if (closed) return;
      // An older attempt can still be in the remote participant's slot.
      if (remote?.type === type && remote.id === id && remote.sdp) {
        await pc.setRemoteDescription({ type, sdp: remote.sdp });
        if (!closed && !caller) await publish("answer");
        clearTimeout(deadline);
        // No trickle ICE in this path. If neither description included a
        // candidate, neither browser has an address to try. A candidate on
        // just one side can still work through a peer-reflexive route.
        if (!closed && !publishedCandidates && !/^a=candidate:/m.test(remote.sdp)) {
          fail("No direct connection or TURN relay was available.");
        }
        return;
      }
      await wait(POLL_MS);
    }
  }

  // Give the caller a chance to install state listeners before any callback.
  void Promise.resolve().then(negotiate).catch(() => {
    fail("The browsers could not negotiate a media connection.");
  });
  return { pc, close };
}
