import type { MovieListItem, MovieStatus } from '../../core/api/api.types';

/** The part of a board column that live events change. */
export interface LiveColumn {
  cards: MovieListItem[];
  /** non-null = more cards exist below the loaded ones. */
  nextCursor: string | null;
}

export type LiveBoardEvent =
  { type: 'upsert'; card: MovieListItem & { rank: string } } | { type: 'removed'; id: string };

interface Decimal {
  negative: boolean;
  int: string;
  frac: string;
}

function parseDecimal(value: string): Decimal {
  const negative = value.startsWith('-');
  const [intRaw = '0', fracRaw = ''] = (negative ? value.slice(1) : value).split('.');
  const int = intRaw.replace(/^0+(?=\d)/, '');
  const frac = fracRaw.replace(/0+$/, '');
  // -0 and 0 are equal.
  return { negative: negative && !(int === '0' && frac === ''), int, frac };
}

function compareMagnitude(a: Decimal, b: Decimal): number {
  if (a.int.length !== b.int.length) return a.int.length < b.int.length ? -1 : 1;
  if (a.int !== b.int) return a.int < b.int ? -1 : 1;
  const width = Math.max(a.frac.length, b.frac.length);
  const fa = a.frac.padEnd(width, '0');
  const fb = b.frac.padEnd(width, '0');
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}

/**
 * Compares two PostgreSQL numeric texts ("-1797237756.310128", "1.5", "100") exactly. Ranks are
 * unbounded decimals: through a JS number two different long ranks could compare equal.
 */
export function compareRank(a: string, b: string): number {
  const da = parseDecimal(a);
  const db = parseDecimal(b);
  if (da.negative !== db.negative) return da.negative ? -1 : 1;
  const magnitude = compareMagnitude(da, db);
  return da.negative ? -magnitude : magnitude;
}

/** Server board order: (rank, id). A card without a rank (shouldn't happen) sorts last. */
function compareCards(a: MovieListItem, b: MovieListItem): number {
  if (a.rank === undefined || b.rank === undefined) {
    if (a.rank === b.rank) return 0;
    return a.rank === undefined ? 1 : -1;
  }
  return compareRank(a.rank, b.rank) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function locate<C extends LiveColumn>(
  columns: Record<MovieStatus, C>,
  id: string,
): { status: MovieStatus; index: number } | null {
  for (const status of Object.keys(columns) as MovieStatus[]) {
    const index = columns[status].cards.findIndex((card) => card.id === id);
    if (index >= 0) return { status, index };
  }
  return null;
}

/**
 * Applies one live event to the loaded columns; returns the same object when nothing changes.
 * Events are snapshots with a version (they may repeat or come late):
 * - older than the card shown → ignored;
 * - same version → fields refreshed in place (our own move: the card is already where the user
 *   dropped it, only its rank was unknown);
 * - newer / unknown card → removed from where it is, inserted at its (rank, id) place — unless
 *   that place is below the last loaded card of a column with more to load: "Load more" brings it.
 */
export function applyLiveEvent<C extends LiveColumn>(
  columns: Record<MovieStatus, C>,
  event: LiveBoardEvent,
): Record<MovieStatus, C> {
  const id = event.type === 'upsert' ? event.card.id : event.id;
  const found = locate(columns, id);

  if (event.type === 'removed') {
    if (found === null) return columns;
    const column = columns[found.status];
    return {
      ...columns,
      [found.status]: { ...column, cards: column.cards.filter((card) => card.id !== id) },
    };
  }

  const incoming = event.card;
  let next = columns;
  if (found !== null) {
    const current = columns[found.status].cards[found.index]!;
    if (current.version > incoming.version) return columns;
    if (current.version === incoming.version) {
      if (current.rank === incoming.rank && current.title === incoming.title) return columns;
      const column = columns[found.status];
      const cards = [...column.cards];
      cards[found.index] = { ...current, rank: incoming.rank, title: incoming.title };
      return { ...columns, [found.status]: { ...column, cards } };
    }
    const column = columns[found.status];
    next = {
      ...columns,
      [found.status]: { ...column, cards: column.cards.filter((c) => c.id !== id) },
    };
  }

  const target = next[incoming.status];
  if (target === undefined) return next;
  let index = target.cards.findIndex((card) => compareCards(incoming, card) < 0);
  if (index < 0) {
    if (target.nextCursor !== null) return next; // below the loaded part of the column
    index = target.cards.length;
  }
  const cards = [...target.cards];
  cards.splice(index, 0, { ...incoming });
  return { ...next, [incoming.status]: { ...target, cards } };
}
