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
const PRIVATE_HEX_RUN = /(?<![0-9a-f])[\da-f]{32,}(?![0-9a-f])/giu;
const isLocator = (value: string): boolean => /^(?:https?:\/\/|magnet:\?)/iu.test(value);
/** Sanitize display/model text; private locators remain only in candidate storage. */
export function safeText(value: string, secrets: readonly string[] = [], multiline = false): string {
  const scrubbed = secrets.filter(secret => secret.length > 0).reduce((text, secret) => text.split(secret).join('[redacted]'), value);
  return scrubbed.replace(PRIVATE_LINK, '[private link]')
    .replace(PRIVATE_HEX_RUN, '[private identifier]')
    .replace(multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu : /[\u0000-\u001f\u007f]/gu, ' ');
}
export function physicalRelease(release: Pick<Release, 'infoHash' | 'indexerId' | 'guid'>): string {
  return createHash('sha256').update(release.infoHash?.toLowerCase() || `${release.indexerId}:${release.guid}`).digest('hex');
}
export function safeReleaseObservation(r: Release, secrets: string[] = [], includeCategories = false): CandidateObservation {
  const privateValues = [...secrets, r.guid, r.downloadUrl ?? '', r.magnetUrl ?? '', r.infoHash ?? ''];
  const byLength = (a: string, b: string) => b.length - a.length;
  const knownLocators = [r.downloadUrl, r.magnetUrl, ...(isLocator(r.guid) ? [r.guid] : [])]
    .filter((value): value is string => !!value).sort(byLength);
  const spacedLocators = knownLocators.filter(value => /\s/u.test(value));
  const knownSecrets = secrets.filter(value => value.length > 0).sort(byLength);
  const hashRun = r.infoHash ? new RegExp(`[0-9a-f]*${escapeRegExp(r.infoHash)}[0-9a-f]*`, 'giu') : undefined;
  const removeExact = (value: string, known: readonly string[], replacement: string) => known.reduce((text, item) => text.split(item).join(replacement), value);
  const clean = (value: string) => {
    const withoutSpacedLocators = removeExact(value, spacedLocators, '[private link]');
    const withoutLinks = withoutSpacedLocators.replace(PRIVATE_LINK, '[private link]');
    const withoutLocators = removeExact(withoutLinks, knownLocators, '[private link]');
    const withoutSecrets = removeExact(withoutLocators, knownSecrets, '[redacted]');
    const withoutGuid = r.guid && !isLocator(r.guid) ? withoutSecrets.split(r.guid).join('[redacted]') : withoutSecrets;
    return safeText(hashRun ? withoutGuid.replace(hashRun, '[private identifier]') : withoutGuid, privateValues);
  };
  return { title: clean(r.title), indexer: clean(r.indexer), size: r.size, seeders: r.seeders,
    leechers: r.leechers, grabs: r.grabs, age: r.age, protocol: r.protocol, indexerFlags: r.indexerFlags.map(clean),
    ...(includeCategories ? { categories: r.categories.map(c => ({ id: c.id, name: clean(c.name) })) } : {}),
    scope: parseReleaseCoverage(r.title) };
}
