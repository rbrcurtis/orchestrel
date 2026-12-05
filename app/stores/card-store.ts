import { makeAutoObservable, runInAction } from 'mobx';
import type { Card, Column, FileRef } from '../../src/shared/ws-protocol';
import { getWsClient } from '../lib/ws-client';

export const DEFAULT_NEW_CARD_TITLE = 'New Card';

export class CardStore {
  cards = new Map<number, Card>();
  hydrated = false;
  private _onCardChange: ((card: Card, previousColumn: string | undefined) => void) | null = null;

  constructor() {
    makeAutoObservable<this, '_onCardChange'>(this, { _onCardChange: false });
  }

  setOnCardChange(fn: (card: Card, previousColumn: string | undefined) => void): void {
    this._onCardChange = fn;
  }

  cardsByColumn(col: string): Card[] {
    const items = Array.from(this.cards.values()).filter((c) => c.column === col);
    const base = (a: Card, b: Card) =>
      col === 'running'
        ? a.position - b.position
        : col === 'archive'
          ? b.updatedAt.localeCompare(a.updatedAt)
          : a.updatedAt.localeCompare(b.updatedAt);
    if (col === 'archive') return items.sort(base);
    return items.sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0) || base(a, b));
  }

  get cardsByCreatedDesc(): Card[] {
    return Array.from(this.cards.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get cardsByUpdatedDesc(): Card[] {
    return Array.from(this.cards.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getCard(id: number): Card | undefined {
    return this.cards.get(id);
  }

  mergeCard(card: Card): void {
    const existing = this.cards.get(card.id);
    if (!existing) {
      this.cards.set(card.id, card);
      this._onCardChange?.(card, undefined);
      return;
    }
    if (card.updatedAt < existing.updatedAt) return;
    const previousColumn = existing.column;
    Object.assign(existing, card);
    if (previousColumn !== existing.column) this._onCardChange?.(existing, previousColumn);
  }

  hydrate(items: unknown[], replace = false, columns?: string[]) {
    if (replace) {
      if (columns && columns.length > 0) {
        const set = new Set(columns);
        for (const [id, c] of this.cards) {
          if (set.has(c.column)) this.cards.delete(id);
        }
      } else {
        this.cards.clear();
      }
      this.hydrated = true;
    }
    for (const c of items) {
      this.mergeCard(c as Card);
    }
  }

  async loadPage(column: Column, cursor?: number, limit = 20): Promise<{ nextCursor?: number; total: number }> {
    const res = (await getWsClient().emit('page', { column, cursor, limit })) as {
      cards: Card[];
      nextCursor?: number;
      total: number;
    };
    runInAction(() => {
      for (const c of res.cards) this.mergeCard(c);
    });
    return { nextCursor: res.nextCursor, total: res.total };
  }

  async search(query: string): Promise<void> {
    const res = (await getWsClient().emit('search', { query })) as { cards: Card[]; total: number };
    runInAction(() => {
      for (const c of res.cards) this.mergeCard(c);
    });
  }

  handleDeleted(id: number) {
    this.cards.delete(id);
  }

  serialize(): Card[] {
    return Array.from(this.cards.values()).filter((c) => c.column !== 'archive' && c.column !== 'backlog');
  }

  async createCard(data: {
    title: string;
    description?: string | null;
    column?: Column | null;
    projectId?: number | null;
    model?: string;
    provider?: string;
    thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'adaptive';
    summarizeThreshold?: number;
    worktreeBranch?: string | null;
    sourceBranch?: 'HEAD' | 'main' | 'dev' | null;
    pendingInitialFiles?: FileRef[];
  }): Promise<Card> {
    const card = (await getWsClient().emit('card:create', {
      title: data.title,
      description: data.description ?? undefined,
      column: data.column ?? undefined,
      projectId: data.projectId,
      model: data.model,
      provider: data.provider,
      thinkingLevel: data.thinkingLevel,
      summarizeThreshold: data.summarizeThreshold,
      worktreeBranch: data.worktreeBranch,
      sourceBranch: data.sourceBranch,
      pendingInitialFiles: data.pendingInitialFiles,
    })) as Card;
    runInAction(() => this.mergeCard(card));
    return card;
  }

  async createChatCard(data: {
    description: string;
    projectId: number;
    model?: string;
    thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'adaptive';
    summarizeThreshold?: number;
    pendingInitialFiles?: FileRef[];
  }): Promise<Card> {
    let title = DEFAULT_NEW_CARD_TITLE;

    try {
      const suggested = await this.suggestTitle(data.description);
      if (typeof suggested === 'string' && suggested.trim()) {
        title = suggested.trim();
      }
    } catch {}

    const card = (await getWsClient().emit('card:create', {
      title,
      description: data.description,
      column: 'running',
      projectId: data.projectId,
      model: data.model,
      thinkingLevel: data.thinkingLevel,
      summarizeThreshold: data.summarizeThreshold,
      archiveOthers: true,
      pendingInitialFiles: data.pendingInitialFiles,
    })) as Card;
    runInAction(() => this.mergeCard(card));
    return card;
  }

  async updateCard(data: {
    id: number;
    title?: string;
    description?: string | null;
    column?: Column;
    position?: number;
    projectId?: number | null;
    priority?: boolean;
    provider?: string;
    model?: string;
    summarizeThreshold?: number;
    thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'adaptive';
    worktreeBranch?: string | null;
    sourceBranch?: 'HEAD' | 'main' | 'dev' | null;
  }): Promise<Card> {
    const existing = this.cards.get(data.id);
    const backup = existing ? { ...existing } : null;
    if (existing) this.mergeCard({ ...existing, ...data } as Card);

    try {
      const card = (await getWsClient().emit('card:update', {
        ...data,
        description: data.description ?? undefined,
      })) as Card;
      runInAction(() => this.mergeCard(card));
      return card;
    } catch (err) {
      runInAction(() => {
        if (backup) this.mergeCard(backup as Card);
      });
      throw err;
    }
  }

  async deleteCard(id: number): Promise<void> {
    const existing = this.cards.get(id);
    this.cards.delete(id);

    try {
      await getWsClient().emit('card:delete', { id });
    } catch (err) {
      runInAction(() => {
        if (existing) this.cards.set(id, existing);
      });
      throw err;
    }
  }

  async generateTitle(id: number): Promise<void> {
    await getWsClient().emit('card:generateTitle', { id });
  }

  async suggestTitle(description: string): Promise<string | null> {
    const res = await getWsClient().emit('card:suggestTitle', { description });
    return typeof res === 'string' ? res : null;
  }
}
