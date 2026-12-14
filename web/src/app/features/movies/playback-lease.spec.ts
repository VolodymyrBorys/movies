import type { Playback } from '../../core/api/api.types';
import {
  MAX_REFRESHES_WITHOUT_PROGRESS,
  PLAYBACK_EXPIRY_MARGIN_MS,
  isLeaseExpired,
  leaseFromPlayback,
  onPlaybackError,
} from './playback-lease';

const playback = (over: Partial<Playback> = {}): Playback => ({
  url: '/movies-media/samples/sample-720p.mp4?X-Amz-Signature=abc',
  expiresAt: '2026-12-14T10:15:00.000Z',
  expiresInSeconds: 900,
  contentType: 'video/mp4',
  ...over,
});

describe('playback lease', () => {
  const received = 1_000_000;

  it('counts the deadline from expiresInSeconds on the local clock, not the server expiresAt', () => {
    // expiresAt is a server timestamp far in the past for this "local clock": ignored.
    const lease = leaseFromPlayback(playback({ expiresAt: '1970-01-01T00:00:00.000Z' }), received);
    expect(lease.expiresAtMs).toBe(received + 900_000);
    expect(lease.url).toContain('X-Amz-Signature');
  });

  it('is expired a safety margin before the deadline', () => {
    const lease = leaseFromPlayback(playback({ expiresInSeconds: 30 }), received);
    const deadline = received + 30_000;
    expect(isLeaseExpired(lease, deadline - PLAYBACK_EXPIRY_MARGIN_MS - 1)).toBe(false);
    expect(isLeaseExpired(lease, deadline - PLAYBACK_EXPIRY_MARGIN_MS)).toBe(true);
    expect(isLeaseExpired(lease, deadline + 60_000)).toBe(true);
  });

  it('refreshes an expired URL on a media error', () => {
    const lease = leaseFromPlayback(playback({ expiresInSeconds: 30 }), received);
    expect(onPlaybackError(lease, received + 31_000, 0)).toBe('refresh');
  });

  it('fails (no refresh loop) when the URL is still valid: the error is not expiry', () => {
    const lease = leaseFromPlayback(playback(), received);
    expect(onPlaybackError(lease, received + 1_000, 0)).toBe('fail');
  });

  it('stops refreshing after repeated refreshes without progress', () => {
    const lease = leaseFromPlayback(playback({ expiresInSeconds: 30 }), received);
    const late = received + 60_000;
    expect(onPlaybackError(lease, late, MAX_REFRESHES_WITHOUT_PROGRESS - 1)).toBe('refresh');
    expect(onPlaybackError(lease, late, MAX_REFRESHES_WITHOUT_PROGRESS)).toBe('fail');
  });
});
