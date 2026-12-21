import { describe, expect, it } from "vitest";
import { sanitizeStatus } from "./sanitize";

describe("fallback signaling status", () => {
  it("omits empty, malformed or non-v4 fallback requests", () => {
    const nonce = "afc8cdbd-666d-4e0b-921a-fce3bafb885e";
    const peerId = "a";
    const bad = [
      null,
      "a",
      { peerId: "", nonce },
      { peerId: 1, nonce },
      { peerId: "a:b", nonce },
      { peerId: "a".repeat(65), nonce },
      { peerId, nonce: 1 },
      { peerId, nonce: nonce.slice(1) },
      { peerId, nonce: nonce.replace("-4", "-5") },
      { peerId, nonce: nonce.replace("-9", "-1") },
    ];
    for (const fallback of [null, false, { peerId, nonce }, [], bad]) {
      expect(sanitizeStatus({ fallback })).not.toHaveProperty("fallback");
    }
  });

  it("keeps only the first valid request for up to five distinct peers", () => {
    const nonce = "afc8cdbd-666d-4e0b-921a-fce3bafb885e";
    const peerId = "a".repeat(64);
    const fallback = [
      { peerId, nonce: "invalid" },
      { peerId, nonce, extra: "discard" },
      { peerId, nonce: nonce.toUpperCase() },
      ...["A_1-x", "b", "c", "d", "e"].map((id) => ({ peerId: id, nonce })),
    ];
    expect(sanitizeStatus({ fallback }).fallback).toEqual([
      { peerId, nonce },
      { peerId: "A_1-x", nonce },
      { peerId: "b", nonce },
      { peerId: "c", nonce },
      { peerId: "d", nonce },
    ]);
  });
});
