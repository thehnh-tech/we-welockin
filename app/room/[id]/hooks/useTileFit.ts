import { useLayoutEffect, useState, type RefCallback } from "react";
import { fitTiles } from "@/lib/tiles";

const GAP = 8;

/** Measures the space left for people and writes the tile size where the
 *  phone layout reads it. The desktop grid ignores it. */
export function useTileFit(count: number): RefCallback<HTMLDivElement> {
  const [grid, setGrid] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!grid || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const tile = fitTiles(count, grid.clientWidth, grid.clientHeight, GAP);
      grid.style.setProperty("--wl-tile-w", `${tile.width}px`);
      grid.style.setProperty("--wl-tile-h", `${tile.height}px`);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(grid);
    return () => watch.disconnect();
  }, [grid, count]);
  return setGrid;
}
