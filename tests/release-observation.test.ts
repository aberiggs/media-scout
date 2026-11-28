import { describe, expect, it } from 'vitest';
import { safeReleaseObservation, safeText } from '../src/search/release-observation';
import { releaseSchema } from '../src/types/prowlarr';

describe('release observation sanitization', () => {
  it('redacts a known info hash case-insensitively beside filename separators', () => {
    const hash = 'a'.repeat(40);
    const release = releaseSchema.parse({
      guid: 'guid', indexerId: 1, indexer: 'Index', title: `Show_${hash.toUpperCase()}.1080p`,
      publishDate: '', protocol: 'torrent', infoHash: hash,
    });
    expect(safeReleaseObservation(release).title).toBe('Show_[private identifier].1080p');
  });

  it('redacts unknown hex identifiers adjacent to underscores', () => {
    expect(safeText(`Show_${'e'.repeat(40)}.1080p`)).toBe('Show_[private identifier].1080p');
    expect(safeText('Show 1080p WEB-DL')).toBe('Show 1080p WEB-DL');
  });
});
