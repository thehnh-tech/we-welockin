// How to share a phone screen between the people of a call: every tile whole,
// same size, as large as possible, and never so flat or so thin that a face
// is cut. Pure, so the sizes can be tested.

export type Tiles = { cols: number; width: number; height: number };

const TALLEST = 3 / 4;
const WIDEST = 16 / 10;

export function fitTiles(count: number, width: number, height: number, gap: number): Tiles {
  let best: Tiles = { cols: 1, width: 0, height: 0 };
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const cellW = (width - gap * (cols - 1)) / cols;
    const cellH = (height - gap * (rows - 1)) / rows;
    if (cellW <= 0 || cellH <= 0) continue;
    const w = Math.floor(Math.min(cellW, cellH * WIDEST));
    const h = Math.floor(Math.min(cellH, cellW / TALLEST));
    if (w * h > best.width * best.height) best = { cols, width: w, height: h };
  }
  return best;
}
