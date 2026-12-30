import { describe, expect, it } from "vitest";
import { fitTiles } from "./tiles";

const GAP = 8;
// What is left for people inside the app: phone upright, then sideways.
const SCREENS = [
  [366, 540],
  [336, 400],
  [296, 330],
  [650, 345],
  [560, 310],
] as const;

describe("fitTiles", () => {
  it("shows everybody at once, on every phone, both ways up", () => {
    for (const [w, h] of SCREENS) {
      for (let people = 1; people <= 6; people++) {
        const tile = fitTiles(people, w, h, GAP);
        const rows = Math.ceil(people / tile.cols);
        expect(tile.cols * tile.width + (tile.cols - 1) * GAP).toBeLessThanOrEqual(w);
        expect(rows * tile.height + (rows - 1) * GAP).toBeLessThanOrEqual(h);
        // Large enough to recognise someone.
        expect(Math.min(tile.width, tile.height)).toBeGreaterThanOrEqual(90);
        const shape = tile.width / tile.height;
        expect(shape).toBeGreaterThan(0.73);
        expect(shape).toBeLessThan(1.62);
      }
    }
  });

  it("puts two people side by side when the phone is held sideways, one above the other upright", () => {
    expect(fitTiles(2, 650, 345, GAP).cols).toBe(2);
    expect(fitTiles(2, 366, 540, GAP).cols).toBe(1);
    expect(fitTiles(4, 366, 540, GAP).cols).toBe(2);
    expect(fitTiles(6, 650, 345, GAP).cols).toBe(3);
  });

  it("asks for nothing before the screen is measured", () => {
    expect(fitTiles(3, 0, 0, GAP)).toEqual({ cols: 1, width: 0, height: 0 });
  });
});
