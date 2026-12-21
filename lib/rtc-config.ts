import type { PeerJSOption } from "peerjs";

// Client-side WebRTC configuration, driven by NEXT_PUBLIC_* env so a deployment
// can add a TURN server (required behind symmetric NAT / strict firewalls) and
// point at a self-hosted peerjs-server without code changes. All values are
// inlined at build time.

export function buildIceServers(defaults: RTCIceServer[] = []): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:global.stun.twilio.com:3478" },
  ];

  // NEXT_PUBLIC_TURN_URL may be a single url or a comma-separated list.
  const turnUrl = process.env.NEXT_PUBLIC_TURN_URL;
  const username = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const credential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;
  if (turnUrl && username && credential) {
    const urls = turnUrl
      .split(",")
      .map((s) => s.trim())
      .filter((url) => /^turns?:[^/\s]+$/i.test(url));
    if (urls.length) return [...servers, { urls, username, credential }];
  }

  // PeerJS replaces its entire RTCConfiguration when passed a config. Keep
  // its bundled TURN fallback on the public service, including on mobile
  // networks where STUN alone cannot establish a route between the peers.
  if (!process.env.NEXT_PUBLIC_PEER_HOST) {
    for (const server of defaults) {
      const urls = [server.urls].flat().filter((url) => /^turns?:/i.test(url));
      if (urls.length) servers.push({ ...server, urls });
    }
  }

  return servers;
}

export function buildPeerOptions(iceServers: RTCIceServer[]): PeerJSOption {
  const options: PeerJSOption = {
    debug: 1,
    config: { iceServers },
  };

  // Self-hosted signaling (optional). Without these, PeerJS uses its public
  // cloud broker.
  const host = process.env.NEXT_PUBLIC_PEER_HOST;
  if (host) {
    options.host = host;
    const port = process.env.NEXT_PUBLIC_PEER_PORT;
    if (port && Number.isFinite(Number(port))) options.port = Number(port);
    const path = process.env.NEXT_PUBLIC_PEER_PATH;
    if (path) options.path = path;
    const secure = process.env.NEXT_PUBLIC_PEER_SECURE;
    if (secure) options.secure = secure === "true";
  }

  return options;
}

// Human-friendly messages for fatal PeerJS error types — charter voice: second
// person, no technical jargon (details stay in console.error). Transient types
// (e.g. "peer-unavailable" when someone just left) return null = no banner.
export function peerErrorMessage(type: string | undefined): string | null {
  switch (type) {
    case "browser-incompatible":
      return "Your browser is too old for video calls. Update it and try again.";
    case "network":
    case "socket-error":
    case "socket-closed":
      return "Connection lost. Retrying…";
    case "server-error":
      return "The call service is unavailable. Retrying…";
    case "invalid-key":
    case "ssl-unavailable":
      return "The service is briefly unavailable. Try again in a moment.";
    case "unavailable-id":
      return "Rejoining the call with a new connection…";
    case "webrtc":
      return "The video connection failed. Check your internet.";
    default:
      return null;
  }
}
