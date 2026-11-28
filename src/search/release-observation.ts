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
const PRIVATE_HEX = /(?<![0-9a-f])[\da-f]{32,}(?![0-9a-f])/giu;
/** Sanitize display/model text; private locators remain only in candidate storage. */
export function safeText(value: string, secrets: readonly string[] = [], multiline = false): string {
  const scrubbed = secrets.filter(secret => secret.length > 0).reduce((text, secret) => text.split(secret).join('[redacted]'), value);
  return scrubbed.replace(PRIVATE_LINK, '[private link]')
    .replace(PRIVATE_HEX, '[private identifier]')
    .replace(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu : /[\u0000-\u001f\u007f]/gu, ' ');
}
export function physicalRelease(release: Pick<Release, 'infoHash' | 'indexerId' | 'guid'>): string {
  return createHash('sha256').update(release.infoHash?.toLowerCase() || `${release.indexerId}:${release.guid}`).digest('hex');
}
export function safeReleaseObservation(r: Release, secrets: string[] = [], includeCategories = false): CandidateObservation {
  const privateValues = [...secrets, r.guid, r.downloadUrl ?? '', r.magnetUrl ?? '', r.infoHash ?? ''];
  const knownHash = r.infoHash ? new RegExp(escapeRegExp(r.infoHash), 'giu') : undefined;
  const clean = (value: string) => {
    const withoutLocators = value.replace(PRIVATE_LINK, '[private link]');
    return safeText(knownHash ? withoutLocators.replace(knownHash, '[private identifier]') : withoutLocators, privateValues);
  };
  return { title: clean(r.title), indexer: clean(r.indexer), size: r.size, seeders: r.seeders,
    leechers: r.leechers, grabs: r.grabs, age: r.age, protocol: r.protocol, indexerFlags: r.indexerFlags.map(clean),
    ...(includeCategories ? { categories: r.categories.map(c => ({ id: c.id, name: clean(c.name) })) } : {}),
    scope: parseReleaseCoverage(r.title) };
}
