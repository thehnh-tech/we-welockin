// A healthy presence heartbeat runs well within the 30s server seat TTL.
// A 429 with an explicit Retry-After takes priority over that target.
export const HEARTBEAT_MS = 10_000; // announce/heartbeat interval (also the peer poll)
// Right after joining, beat faster for a moment: the heartbeat doubles as the
// roster poll, and with "lower id initiates" a newcomer may otherwise stare at
// an empty room for a full interval waiting to be called.
export const JOIN_BURST_DELAYS_MS = [2_000, 5_000];
// Upper bound for client backoff when the server does not give a longer delay.
export const HEARTBEAT_BACKOFF_MAX_MS = 20_000;
export const ROOM_FULL_RETRY_MS = 32_000; // allow a stale seat to expire after refresh
export const ANNOUNCE_TIMEOUT_MS = 8_000; // abort a hung announce fetch
export const ROOMS_POLL_MS = 4_000; // home page rooms-list refresh
// Per-sender video ceiling. A full room is 5 outgoing streams; uncapped VGA
// VP8 runs ~1-1.4 Mbps each, saturating a laptop uplink on campus Wi-Fi.
export const VIDEO_MAX_BITRATE = 350_000;
