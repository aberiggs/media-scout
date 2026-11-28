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
  const knownSecrets = secrets.filter(value => value.length > 0).sort(byLength);
  const hashRun = r.infoHash ? new RegExp(`[0-9a-f]*${escapeRegExp(r.infoHash)}[0-9a-f]*`, 'giu') : undefined;
  const removeLocators = (value: string) => {
    const spans: Array<{ start: number; end: number }> = [];
    for (const match of value.matchAll(new RegExp(PRIVATE_LINK.source, PRIVATE_LINK.flags))) {
      if (match.index !== undefined) spans.push({ start: match.index, end: match.index + match[0].length });
    }
    for (const locator of knownLocators) {
      let index = value.indexOf(locator);
      while (index >= 0) {
        spans.push({ start: index, end: index + locator.length });
        index = value.indexOf(locator, index + locator.length);
      }
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const span of spans) {
      const last = merged.at(-1);
      if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
      else merged.push({ ...span });
    }
    let result = '', cursor = 0;
    for (const span of merged) {
      result += value.slice(cursor, span.start) + '[private link]';
      cursor = span.end;
    }
    return result + value.slice(cursor);
  };
  const removeExact = (value: string, known: readonly string[], replacement: string) => known.reduce((text, item) => text.split(item).join(replacement), value);
  const clean = (value: string) => {
    const withoutLocators = removeLocators(value);
    const withoutSecrets = removeExact(withoutLocators, knownSecrets, '[redacted]');
    const withoutGuid = r.guid && !isLocator(r.guid) ? withoutSecrets.split(r.guid).join('[redacted]') : withoutSecrets;
    return safeText(hashRun ? withoutGuid.replace(hashRun, '[private identifier]') : withoutGuid, privateValues);
  };
  return { title: clean(r.title), indexer: clean(r.indexer), size: r.size, seeders: r.seeders,
    leechers: r.leechers, grabs: r.grabs, age: r.age, protocol: r.protocol, indexerFlags: r.indexerFlags.map(clean),
    ...(includeCategories ? { categories: r.categories.map(c => ({ id: c.id, name: clean(c.name) })) } : {}),
    scope: parseReleaseCoverage(r.title) };
}
