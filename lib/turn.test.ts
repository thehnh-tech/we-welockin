import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { managedTurnEnabled, managedTurnServers } from "./turn";

const provider = vi.fn<typeof fetch>();
const auth = { username: "short-lived-user", credential: "short-lived-password" };
const udp = "turn:turn.cloudflare.com:3478?transport=udp";
const tls = "turns:turn.cloudflare.com:443?transport=tcp";

beforeEach(() => {
  vi.stubGlobal("fetch", provider.mockReset());
  vi.stubEnv("CLOUDFLARE_TURN_KEY_ID", "test-key");
  vi.stubEnv("CLOUDFLARE_TURN_API_TOKEN", "test-token");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("managed TURN", () => {
  it("requires both settings and never accepts a path as a key", async () => {
    expect(managedTurnEnabled()).toBe(true);
    vi.stubEnv("CLOUDFLARE_TURN_KEY_ID", "../other");
    expect(managedTurnEnabled()).toBe(false);
    vi.stubEnv("CLOUDFLARE_TURN_KEY_ID", "test-key");
    vi.stubEnv("CLOUDFLARE_TURN_API_TOKEN", "  ");
    expect(managedTurnEnabled()).toBe(false);
    expect(await managedTurnServers()).toEqual([]);
    expect(provider).not.toHaveBeenCalled();
  });

  it("requests twelve-hour credentials and only retains trusted TURN URLs", async () => {
    provider.mockResolvedValueOnce(Response.json({
      iceServers: { ...auth, token: "extra-data", urls: [
        udp, tls, udp,
        "stun:stun.cloudflare.com:3478",
        "turn:turn.cloudflare.com:53?transport=udp",
        "turn:turn.cloudflare.com.evil.example:3478",
        "turns:turn.cloudflare.com:443?transport=tcp&other=1",
        "turns:turn.cloudflare.com:443@evil.example",
        null,
      ] },
    }));
    expect(await managedTurnServers()).toEqual([{ ...auth, urls: [udp, tls] }]);
    expect(provider).toHaveBeenCalledExactlyOnceWith(
      "https://rtc.live.cloudflare.com/v1/turn/keys/test-key/credentials/generate",
      expect.objectContaining({
        method: "POST", redirect: "error", cache: "no-store",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 43200 }),
      })
    );
  });

  it("supports lists and single URLs and ignores incomplete credentials", async () => {
    provider.mockResolvedValueOnce(Response.json({ iceServers: [
      { ...auth, urls: udp },
      { ...auth, urls: [tls] },
      { username: "user", urls: udp },
      { ...auth, credential: "", urls: udp },
      null,
    ] }));
    expect(await managedTurnServers()).toEqual([
      { ...auth, urls: [udp] }, { ...auth, urls: [tls] },
    ]);
  });

  it("stops waiting after three seconds", async () => {
    vi.useFakeTimers();
    provider.mockImplementationOnce((_, options) => new Promise((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const result = managedTurnServers();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toEqual([]);
    expect(provider.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
