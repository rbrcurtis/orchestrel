import type { TranscriptHistoryPage, TranscriptHistoryRequest } from '../../src/shared/transcript-history';
import { TRANSCRIPT_PAGE_SIZE } from '../../src/shared/transcript-history';
import { getWsClient } from './ws-client';
import { readTranscriptPage, writeTranscriptPage, type TranscriptCacheScope } from './transcript-cache';

async function readCachedPage(
  scope: TranscriptCacheScope | undefined,
  anchor: string,
): Promise<TranscriptHistoryPage | undefined> {
  if (!scope) return undefined;
  const cached = await readTranscriptPage(scope, anchor);
  const page = cached?.payload;
  if (typeof page !== 'object' || page === null || !('records' in page)) return undefined;
  return page as TranscriptHistoryPage;
}

async function requestPage(
  cardId: number,
  request: TranscriptHistoryRequest,
): Promise<TranscriptHistoryPage | undefined> {
  return (await getWsClient()
    .emit('session:history-page', { cardId, page: request })
    .catch((err: unknown) => {
      console.warn('[transcript] page load failed; retaining existing display', err);
      return undefined;
    })) as TranscriptHistoryPage | undefined;
}

export async function loadNewestPage(
  cardId: number,
  sessionId: string,
  scope: TranscriptCacheScope | undefined,
): Promise<TranscriptHistoryPage | undefined> {
  const cached = await readCachedPage(scope, 'latest');
  const usable = cached?.sessionId === sessionId ? cached : undefined;
  const request: TranscriptHistoryRequest = usable?.after
    ? { after: usable.after, prefix: usable.prefix, revision: usable.revision }
    : {};
  let page = await requestPage(cardId, request);
  if (!page || page.sessionId !== sessionId) return undefined;
  let previous = usable && !page.reset ? usable : undefined;
  if (request.after && page.hasNewer) {
    page = await requestPage(cardId, {});
    if (!page || page.sessionId !== sessionId) return undefined;
    previous = undefined;
  }
  const records = previous ? [...previous.records, ...page.records].slice(-TRANSCRIPT_PAGE_SIZE) : page.records;
  const merged: TranscriptHistoryPage = {
    ...page,
    records,
    before: records[0]?.id ?? null,
    after: records.at(-1)?.id ?? null,
    hasOlder: previous
      ? previous.hasOlder || previous.records.length + page.records.length > TRANSCRIPT_PAGE_SIZE
      : page.hasOlder,
  };
  if (scope && (!usable || cached?.revision !== merged.revision || previous !== usable || page.records.length > 0)) {
    await writeTranscriptPage(
      scope,
      { anchor: 'latest', revision: merged.revision, payload: merged },
      cached?.revision ?? null,
    );
  }
  return merged;
}

export async function loadPageRange(
  cardId: number,
  page: TranscriptHistoryPage,
  direction: 'older' | 'newer',
  scope: TranscriptCacheScope | undefined,
): Promise<TranscriptHistoryPage | undefined> {
  const cursor = direction === 'older' ? page.before : page.after;
  if (!cursor) return undefined;
  const anchor = `${page.revision}:${direction}:${cursor}`;
  const cached = await readCachedPage(scope, anchor);
  if (cached?.revision === page.revision) return cached;
  const result = await requestPage(
    cardId,
    direction === 'older'
      ? { before: cursor, revision: page.revision }
      : { after: cursor, prefix: page.prefix, revision: page.revision },
  );
  if (!result || result.reset) return undefined;
  if (scope && !cached) {
    await writeTranscriptPage(scope, { anchor, revision: result.revision, payload: result }, null);
  }
  return result;
}
