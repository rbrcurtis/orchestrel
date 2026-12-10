export interface TranscriptHistoryRecord {
  id: string;
  sequence: number;
  message: unknown;
}

export const TRANSCRIPT_PAGE_SIZE = 100;

export interface TranscriptHistoryRequest {
  revision?: string;
  before?: string;
  after?: string;
  prefix?: string;
  anchorOnly?: boolean;
}

export interface TranscriptSessionStart {
  model: string;
  timestamp?: number;
}

export interface TranscriptHistoryPage {
  sessionId: string;
  revision: string;
  records: TranscriptHistoryRecord[];
  before: string | null;
  after: string | null;
  prefix: string;
  hasOlder: boolean;
  hasNewer: boolean;
  reset: boolean;
  sessionStart?: TranscriptSessionStart;
}
