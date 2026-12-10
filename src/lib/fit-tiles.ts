/**
 * The biggest tiles that still show EVERY tile of a grid inside a box of a
 * given width and height — the "Choose your piñata" page on a desktop, where
 * scrolling to find out what else there is should not be needed.
 *
 * A tile is a square picture with fixed trim: `padX` of side padding and
 * border, and `extra` of everything stacked with the picture (padding, the
 * name under it). For each number of rows, the fewest columns that hold the
 * tiles in that many rows is the most even layout (7 + 7 + 5, never
 * 9 + 9 + 1); the row count whose picture comes out largest wins, and a tie
 * goes to fewer rows. Null when even the best picture would be smaller than
 * `minArt` — the caller falls back to a grid that scrolls.
 */
export type TileFit = {
  cols: number;
  rows: number;
  /** The tile's width, px. */
  tileW: number;
  /** The picture's height (and the most its width is worth), px. */
  artH: number;
};

export function fitTiles(o: {
  count: number;
  width: number;
  height: number;
  gap: number;
  padX: number;
  extra: number;
  minArt: number;
  maxArt: number;
}): TileFit | null {
  const { count, width, height, gap, padX, extra, minArt, maxArt } = o;
  if (!(count >= 1) || !(width > 0) || !(height > 0)) return null;
  let best: TileFit | null = null;
  for (let rows = 1; rows <= count; rows++) {
    const cols = Math.ceil(count / rows);
    // a row count that this many columns wouldn't actually use (5 rows of 4
    // hold 19 as well as 5 rows of 4 do — but 6 rows of 4 never happens)
    if (Math.ceil(count / cols) !== rows) continue;
    const w = (width - (cols - 1) * gap) / cols;
    const h = (height - (rows - 1) * gap) / rows;
    const art = Math.floor(Math.min(w - padX, h - extra, maxArt));
    if (art < minArt) continue;
    if (!best || art > best.artH) {
      // a tile much wider than its picture is mostly empty card
      best = { cols, rows, artH: art, tileW: Math.floor(Math.min(w, art * 1.3 + padX)) };
    }
  }
  return best;
}
