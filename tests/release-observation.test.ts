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

  it('removes whole locators before hash redaction so trailing credentials do not survive', () => {
    const hash = 'a'.repeat(40);
    const release = releaseSchema.parse({
      guid: 'guid', indexerId: 1, indexer: 'Index', title: `Show https://tracker.invalid/${hash}?passkey=secret`,
      publishDate: '', protocol: 'torrent', infoHash: hash,
    });
    const title = safeReleaseObservation(release).title;
    expect(title).toBe('Show [private link]');
    expect(title).not.toContain(hash);
    expect(title).not.toContain('passkey');
    expect(title).not.toContain('secret');
  });

  it('removes an exact magnet URI before its embedded spaces can truncate it', () => {
    const hash = 'a'.repeat(40);
    const magnet = `magnet:?xt=urn:btih:${hash}&dn=Some Show&tr=https://tracker.invalid/announce?passkey=secret`;
    const release = releaseSchema.parse({
      guid: 'guid', indexerId: 1, indexer: 'Index', title: `Show ${magnet}`,
      publishDate: '', protocol: 'torrent', infoHash: hash, magnetUrl: magnet,
    });
    const title = safeReleaseObservation(release).title;
    expect(title).toBe('Show [private link]');
    expect(title).not.toContain(hash);
    expect(title).not.toContain('passkey');
    expect(title).not.toContain('secret');
  });

  it('removes a quoted exact magnet URI before a quote can truncate it', () => {
    const hash = 'a'.repeat(40);
    const magnet = `magnet:?xt=urn:btih:${hash}&dn="Show"&tr=https://tracker.invalid/announce?passkey=secret`;
    const release = releaseSchema.parse({
      guid: 'guid', indexerId: 1, indexer: 'Index', title: `Show ${magnet}`,
      publishDate: '', protocol: 'torrent', infoHash: hash, magnetUrl: magnet,
    });
    const title = safeReleaseObservation(release).title;
    expect(title).toBe('Show [private link]');
    expect(title).not.toContain(hash);
    expect(title).not.toContain('passkey');
    expect(title).not.toContain('secret');
  });

  it('removes a locator-valued guid before generic truncation', () => {
    const hash = 'a'.repeat(40);
    const magnet = `magnet:?xt=urn:btih:${hash}&dn=Some Show&tr=https://tracker.invalid/announce?passkey=secret`;
    const release = releaseSchema.parse({
      guid: magnet, indexerId: 1, indexer: 'Index', title: `Show ${magnet}`,
      publishDate: '', protocol: 'torrent', infoHash: hash,
    });
    const title = safeReleaseObservation(release).title;
    expect(title).toBe('Show [private link]');
    expect(title).not.toContain(hash);
    expect(title).not.toContain('passkey');
    expect(title).not.toContain('secret');
  });

  it('removes a whole download URL before a configured base URL secret', () => {
    const base = 'https://prowlarr.example';
    const release = releaseSchema.parse({
      guid: 'guid', indexerId: 1, indexer: 'Index', title: `Show ${base}/download/123?apikey=private-passkey`,
      publishDate: '', protocol: 'torrent', downloadUrl: `${base}/download/original`, infoHash: 'a'.repeat(40),
    });
    const title = safeReleaseObservation(release, [base]).title;
    expect(title).toBe('Show [private link]');
    expect(title).not.toContain('private-passkey');
  });

  it('redacts the whole hex run around a known hash, including ambiguous suffixes', () => {
    const hash = 'a'.repeat(40);
    const release = releaseSchema.parse({
      guid: 'guid', indexerId: 1, indexer: 'Index', title: `Show_${hash}01234567`,
      publishDate: '', protocol: 'torrent', infoHash: hash,
    });
    const title = safeReleaseObservation(release).title;
    expect(title).toBe('Show_[private identifier]');
    expect(title).not.toContain(hash);
    expect(title).not.toContain('01234567');
  });

  it('redacts unknown hex identifiers adjacent to underscores and longer hex runs', () => {
    expect(safeText(`Show_${'e'.repeat(40)}.1080p`)).toBe('Show_[private identifier].1080p');
    const longRun = safeText(`Show_${'a'.repeat(64)}Extended`);
    expect(longRun).not.toContain('a'.repeat(64));
    expect(longRun).toContain('[private identifier]');
    expect(safeText('Show 1080p WEB-DL')).toBe('Show 1080p WEB-DL');
  });
});
