import { createHash } from 'node:crypto';
import type { Release } from '../types/prowlarr';
import { parseReleaseCoverage } from '../core/parser';

export interface CandidateObservation {
  title: string; indexer: string; size: number | null; seeders: number | null;
  leechers: number | null; grabs: number | null; age: number; protocol: string;
  indexerFlags: string[]; categories?: Array<{ id: number; name: string }>;
  scope: ReturnType<typeof parseReleaseCoverage>;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PRIVATE_LINK = /(?:https?:\/\/|magnet:\?)[^\s"<>]+/giu;
const PRIVATE_HASH = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{40})/giu;
const PRIVATE_HEX_RUN = /(?<![0-9a-f])[\da-f]{32,}(?![0-9a-f])/giu;
/** Sanitize display/model text; private locators remain only in candidate storage. */
export function safeText(value: string, secrets: readonly string[] = [], multiline = false): string {
  const scrubbed = secrets.filter(secret => secret.length > 0).reduce((text, secret) => text.split(secret).join('[redacted]'), value);
  return scrubbed.replace(PRIVATE_LINK, '[private link]')
    .replace(PRIVATE_HASH, '[private identifier]')
    .replace(PRIVATE_HEX_RUN, '[private identifier]')
    .replace(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu : /[\u0000-\u001f\u007f]/gu, ' ');
}
export function physicalRelease(release: Pick<Release, 'infoHash' | 'indexerId' | 'guid'>): string {
  return createHash('sha256').update(release.infoHash?.toLowerCase() || `${release.indexerId}:${release.guid}`).digest('hex');
}
export function safeReleaseObservation(r: Release, secrets: string[] = [], includeCategories = false): CandidateObservation {
  const privateValues = [...secrets, r.guid, r.downloadUrl ?? '', r.magnetUrl ?? '', r.infoHash ?? ''];
  const knownHash = r.infoHash ? new RegExp(escapeRegExp(r.infoHash), 'giu') : undefined;
  const knownLocators = [r.downloadUrl, r.magnetUrl].filter((value): value is string => !!value);
  const knownHashes = r.infoHash ? [r.infoHash] : [];
  const removeExact = (value: string, known: readonly string[], replacement: string) => known.reduce((text, item) => text.split(item).join(replacement), value);
  const preLink = [
    ...knownLocators.map(value => ({ value, replacement: '[private link]' })),
    ...secrets.filter(value => value.length > 0).map(value => ({ value, replacement: '[redacted]' })),
  ].sort((a, b) => b.value.length - a.value.length);
  const clean = (value: string) => {
    const withoutKnown = preLink.reduce((text, item) => text.split(item.value).join(item.replacement), value);
    const withoutLinks = withoutKnown.replace(PRIVATE_LINK, '[private link]');
    const withoutGuid = r.guid ? withoutLinks.split(r.guid).join('[redacted]') : withoutLinks;
    const withoutHashes = removeExact(withoutGuid, knownHashes, '[private identifier]');
    return safeText(knownHash ? withoutHashes.replace(knownHash, '[private identifier]') : withoutHashes, privateValues);
  };
  return { title: clean(r.title), indexer: clean(r.indexer), size: r.size, seeders: r.seeders,
    leechers: r.leechers, grabs: r.grabs, age: r.age, protocol: r.protocol, indexerFlags: r.indexerFlags.map(clean),
    ...(includeCategories ? { categories: r.categories.map(c => ({ id: c.id, name: clean(c.name) })) } : {}),
    scope: parseReleaseCoverage(r.title) };
}
