import { afterEach, describe, expect, it, vi } from "vitest";
import { buildIceServers, buildPeerOptions, relayConfig } from "./rtc-config";

const defaults = [
  { urls: "stun:example.org" },
  { urls: ["turn:example.org:3478"], username: "example", credential: "fixture" },
];

afterEach(() => vi.unstubAllEnvs());

describe("media relay selection", () => {
  it.each(["", "0.peerjs.com"])("tries both UDP and TCP on the public broker (%s)", (host) => {
    vi.stubEnv("NEXT_PUBLIC_PEER_HOST", host);
    vi.stubEnv("NEXT_PUBLIC_TURN_URL", "");
    const options = buildPeerOptions(buildIceServers(defaults));
    expect(relayConfig()).toBe("peerjs");
    expect(options.config?.iceServers).toContainEqual({
      ...defaults[1], urls: ["turn:example.org:3478", "turn:example.org:3478?transport=tcp"],
    });
  });

  it("prefers dedicated relay URLs over the public fallback", () => {
    vi.stubEnv("NEXT_PUBLIC_TURN_URL", " turn:relay.test:3478, turns:relay.test:443?transport=tcp ");
    vi.stubEnv("NEXT_PUBLIC_TURN_USERNAME", "test");
    vi.stubEnv("NEXT_PUBLIC_TURN_CREDENTIAL", "fixture");
    const ice = buildIceServers(defaults);
    expect(relayConfig()).toBe("dedicated");
    expect(JSON.stringify(ice)).not.toContain("example.org");
    expect(ice).toContainEqual({
      urls: ["turn:relay.test:3478", "turns:relay.test:443?transport=tcp"],
      username: "test", credential: "fixture",
    });
  });

  it("does not silently route a self-hosted deployment via the public relay", () => {
    vi.stubEnv("NEXT_PUBLIC_PEER_HOST", "private.test");
    vi.stubEnv("NEXT_PUBLIC_TURN_URL", "");
    expect(relayConfig()).toBe("none");
    expect(JSON.stringify(buildIceServers(defaults))).not.toContain("turn:");
  });
});
