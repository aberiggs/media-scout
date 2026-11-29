import { callModel } from '@openrouter/agent';
import { HTTPClient, OpenRouter } from '@openrouter/sdk';
import type { Settings } from './settings';

export const SEARCH_LABEL_INSTRUCTIONS = `You write short titles for a search-history list.
The input is the exact request a user or integration sent.
Reply with one plain-text title, at most 80 characters.
- Name the media and include the season/episode when the request makes them clear.
- When the request is not about one identifiable title, summarize it in a few words.
- Do not use quotes, markdown, labels such as "Title:", or commentary.
- Never invent a title that the request does not support.`;

const LABEL_LIMIT = 120;
const LABEL_DEADLINE_MS = 60_000;

/** Normalize model output without interpreting the request's source format. */
export function cleanSearchLabel(value: string): string | undefined {
  const trimmed = value.trim().replace(/^["'`]+|["'`]+$/gu, '').trim();
  const label = trimmed.replace(/\s+/gu, ' ').replace(/^(?:title|label)\s*:\s*/iu, '').trim()
    .replace(/^["'`]+|["'`]+$/gu, '').trim();
  if (!label || !/\p{L}|\p{N}/u.test(label)) return undefined;
  return label.length > LABEL_LIMIT ? `${label.slice(0, LABEL_LIMIT - 1)}…` : label;
}

export interface SearchLabelInput {
  prompt: string;
  model: string;
  settings: Settings;
  signal: AbortSignal;
}
export type SearchLabeler = (input: SearchLabelInput) => Promise<string | undefined>;

/** One tool-free model call; the search itself never depends on its outcome. */
export function createSearchLabeler(): SearchLabeler {
  return async ({ prompt, model, settings, signal }) => {
    if (!settings.ai.apiKey || !settings.ai.baseUrl || !model || !prompt.trim()) return undefined;
    const client = new OpenRouter({
      apiKey: settings.ai.apiKey,
      serverURL: settings.ai.baseUrl,
      retryConfig: { strategy: 'none' },
      httpClient: new HTTPClient().addHook('beforeRequest', request => {
        if (new URL(request.url).origin !== 'https://openrouter.ai') return;
        request.headers.set('HTTP-Referer', 'https://github.com/aberiggs/media-scout');
        request.headers.set('X-OpenRouter-Title', 'Media Scout');
        request.headers.set('X-OpenRouter-App-Visibility', 'hidden');
        return new Request(request, { redirect: 'error' });
      }),
    });
    const result = callModel(client, {
      model,
      instructions: SEARCH_LABEL_INSTRUCTIONS,
      input: prompt,
      tools: [] as const,
      temperature: 0,
      maxOutputTokens: 1024,
      signal,
    }, { timeoutMs: LABEL_DEADLINE_MS });
    const text = await result.getText();
    const response = await result.getResponse();
    if (response.status !== 'completed' || response.incompleteDetails || response.error) return undefined;
    return cleanSearchLabel(text);
  };
}