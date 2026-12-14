import type { MovieListItem, MovieStatus } from '../../core/api/api.types';
import { applyLiveEvent, compareRank, type LiveColumn } from './board-live';

const card = (n: number, status: MovieStatus, rank: string, version = 1): MovieListItem => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  title: `Movie ${n}`,
  status,
  version,
  rank,
});
const column = (cards: MovieListItem[], nextCursor: string | null = null): LiveColumn => ({
  cards,
  nextCursor,
});
const ids = (cards: MovieListItem[]) => cards.map((c) => c.title);

describe('compareRank', () => {
  it.each([
    ['1', '2', -1],
    ['10', '9', 1], // numeric, not lexicographic
    ['1.5', '1.25', 1],
    ['1.50', '1.5', 0],
    ['-1797237756.310128', '1', -1],
    ['-2', '-1', -1],
    ['-0', '0', 0],
    ['0.5', '-0.5', 1],
    // Differ only beyond double precision: a JS number would call them equal.
    ['0.10000000000000000001', '0.1', 1],
  ])('%s vs %s → %i', (a, b, expected) => {
    expect(Math.sign(compareRank(a, b))).toBe(expected);
  });
});

describe('applyLiveEvent', () => {
  const a = card(1, 'draft', '1');
  const b = card(2, 'draft', '2');
  const c = card(3, 'draft', '3');
  const board = (draft: LiveColumn, published = column([]), archived = column([])) => ({
    draft,
    published,
    archived,
  });

  it('inserts a new card at its rank place', () => {
    const n = card(9, 'draft', '1.5');
    const next = applyLiveEvent(board(column([a, b, c])), {
      type: 'upsert',
      card: { ...n, rank: '1.5' },
    });
    expect(ids(next.draft.cards)).toEqual(['Movie 1', 'Movie 9', 'Movie 2', 'Movie 3']);
  });

  it('moves a card to another column when the event is newer', () => {
    const next = applyLiveEvent(board(column([a, b, c])), {
      type: 'upsert',
      card: { ...b, status: 'published', rank: '-5', version: 2 },
    });
    expect(ids(next.draft.cards)).toEqual(['Movie 1', 'Movie 3']);
    expect(next.published.cards).toEqual([{ ...b, status: 'published', rank: '-5', version: 2 }]);
  });

  it('ignores an event older than the card shown (late or repeated)', () => {
    const shown = board(column([a, { ...b, version: 3 }, c]));
    const next = applyLiveEvent(shown, { type: 'upsert', card: { ...b, rank: '9', version: 2 } });
    expect(next).toBe(shown);
  });

  it('same version (our own move): refreshes the rank in place, does not reorder', () => {
    // The user dropped b on top; the card shows version 2 with the old rank until the event.
    const shown = board(column([{ ...b, version: 2 }, a, c]));
    const next = applyLiveEvent(shown, { type: 'upsert', card: { ...b, rank: '0.5', version: 2 } });
    expect(ids(next.draft.cards)).toEqual(['Movie 2', 'Movie 1', 'Movie 3']);
    expect(next.draft.cards[0]?.rank).toBe('0.5');
  });

  it('does not insert below the loaded part of a column that has more to load', () => {
    const n = card(9, 'draft', '99');
    const shown = board(column([a, b], 'cursor'));
    const next = applyLiveEvent(shown, { type: 'upsert', card: { ...n, rank: '99' } });
    expect(next).toBe(shown);
  });

  it('appends at the end of a fully loaded column', () => {
    const n = card(9, 'draft', '99');
    const next = applyLiveEvent(board(column([a, b])), {
      type: 'upsert',
      card: { ...n, rank: '99' },
    });
    expect(ids(next.draft.cards)).toEqual(['Movie 1', 'Movie 2', 'Movie 9']);
  });

  it('a newer card that moves below the loaded part leaves the view', () => {
    const next = applyLiveEvent(board(column([a, b], 'cursor')), {
      type: 'upsert',
      card: { ...a, rank: '99', version: 2 },
    });
    expect(ids(next.draft.cards)).toEqual(['Movie 2']);
  });

  it('equal ranks order by id, as the server does', () => {
    const n = card(0, 'draft', '2');
    const next = applyLiveEvent(board(column([a, b, c])), {
      type: 'upsert',
      card: { ...n, rank: '2' },
    });
    expect(ids(next.draft.cards)).toEqual(['Movie 1', 'Movie 0', 'Movie 2', 'Movie 3']);
  });

  it('removes a deleted card; unknown ids change nothing', () => {
    const shown = board(column([a, b]));
    expect(ids(applyLiveEvent(shown, { type: 'removed', id: a.id }).draft.cards)).toEqual([
      'Movie 2',
    ]);
    expect(applyLiveEvent(shown, { type: 'removed', id: 'nope' })).toBe(shown);
  });
});
