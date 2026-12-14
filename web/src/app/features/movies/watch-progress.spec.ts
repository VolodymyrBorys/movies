import type { ProgressUpdate } from '../../core/api/api.types';
import {
  HEARTBEAT_INTERVAL_MS,
  ProgressReporter,
  formatPlaybackTime,
  resumePosition,
} from './watch-progress';

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';

function reporter(): { r: ProgressReporter; sent: ProgressUpdate[] } {
  const sent: ProgressUpdate[] = [];
  const r = new ProgressReporter((u) => sent.push(u), SESSION);
  return { r, sent };
}

describe('resumePosition', () => {
  const p = (positionSeconds: number, durationSeconds = 600) => ({
    positionSeconds,
    durationSeconds,
    updatedAt: '2026-12-14T10:00:00.000001Z',
  });

  it('offers a saved position in the middle', () => {
    expect(resumePosition(p(272.4))).toBe(272.4);
  });

  it.each([
    ['nothing saved', null],
    ['under 5 s', p(4.9)],
    ['15 s before the end', p(585)],
    ['at the end', p(600)],
  ])('offers nothing when %s', (_case, progress) => {
    expect(resumePosition(progress)).toBeNull();
  });
});

describe('formatPlaybackTime', () => {
  it.each([
    [0, '0:00'],
    [9.9, '0:09'],
    [272.4, '4:32'],
    [3725, '1:02:05'],
    [-3, '0:00'],
  ])('%s s → %s', (seconds, text) => {
    expect(formatPlaybackTime(seconds)).toBe(text);
  });
});

describe('ProgressReporter', () => {
  it('sends nothing until armed (start position not applied yet)', () => {
    const { r, sent } = reporter();
    r.tick(0, 600, 0);
    r.flush(0, 600, 0);
    expect(sent).toEqual([]);
  });

  it('throttles ticks to one per interval; flush sends at once', () => {
    const { r, sent } = reporter();
    r.arm();
    r.tick(10, 600, 1_000);
    r.tick(11, 600, 1_000 + HEARTBEAT_INTERVAL_MS - 1);
    r.flush(12, 600, 1_000 + HEARTBEAT_INTERVAL_MS - 1); // pause: immediate
    r.tick(30, 600, 1_000 + 2 * HEARTBEAT_INTERVAL_MS);

    expect(sent.map((u) => [u.positionSeconds, u.seq])).toEqual([
      [10, 0],
      [12, 1],
      [30, 2],
    ]);
    expect(new Set(sent.map((u) => u.sessionId))).toEqual(new Set([SESSION]));
  });

  it('flush skips an unchanged position', () => {
    const { r, sent } = reporter();
    r.arm();
    r.flush(42, 600, 0);
    r.flush(42, 600, 1);
    expect(sent).toHaveLength(1);
  });

  it('skips an unknown duration and clamps the position into [0, duration]', () => {
    const { r, sent } = reporter();
    r.arm();
    r.flush(5, Number.NaN, 0);
    r.flush(5, Infinity, 0);
    r.flush(600.2, 600, 0);
    expect(sent).toEqual([
      { positionSeconds: 600, durationSeconds: 600, sessionId: SESSION, seq: 0 },
    ]);
  });

  it('stops after disarm (source change), resumes after arm with the next seq', () => {
    const { r, sent } = reporter();
    r.arm();
    r.flush(1, 600, 0);
    r.disarm();
    r.flush(0, 600, 1);
    r.arm();
    r.flush(2, 600, 2);
    expect(sent.map((u) => [u.positionSeconds, u.seq])).toEqual([
      [1, 0],
      [2, 1],
    ]);
  });
});
