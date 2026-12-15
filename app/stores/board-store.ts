import { makeAutoObservable } from 'mobx';
import type { Card } from '../../src/shared/ws-protocol';
import type { PinTarget, SlotState } from '../lib/resolve-pin';
import { resolvePinnedCards } from '../lib/resolve-pin';
import {
  applyCloseSlot,
  applyColumnCountChange,
  applyDropCard,
  applyEviction,
  applyOnCardCreated,
  applyPinSlot,
  applyReleaseHotseat,
  applySelectCard,
  applyUnpinSlot,
  displayedSlotCardId,
  findSlotsToRecalc,
} from '../lib/use-slots';
import {
  readProjectFilter,
  writeProjectFilter,
  type ProjectFilter,
} from '../lib/project-filter';
import type { RootStore } from './root-store';

const SLOTS_KEY = 'dispatcher-slots';
const OLD_SLOTS_KEY = 'dispatcher-column-slots';
const OLD_PINS_KEY = 'dispatcher-column-pins';
const COLUMN_COUNT_KEY = 'dispatcher-column-count';

function readLocalStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalStorage<T>(key: string, value: T) {
  if (typeof window === 'undefined') return;
  localStorage.setItem(key, JSON.stringify(value));
}

export class BoardStore {
  slots: SlotState[];
  flashSlot: number | null = null;
  columnCount: number;
  projectFilter: ProjectFilter;
  focusedCardId: number | null = null;
  private root: RootStore;
  private prevResolved = new Map<number, number>();
  private prevCardColumns = new Map<number, string>();
  private cardsSeen = false;

  constructor(root: RootStore) {
    this.root = root;
    let initialSlots: SlotState[] | null = null;
    if (typeof window !== 'undefined') {
      if (localStorage.getItem(SLOTS_KEY) == null) {
        const oldSlots = readLocalStorage<(number | null)[] | null>(OLD_SLOTS_KEY, null);
        const oldPins = readLocalStorage<(number | null)[] | null>(OLD_PINS_KEY, null);
        if (oldSlots != null || oldPins != null) {
          const len = Math.max(oldSlots?.length ?? 0, oldPins?.length ?? 0);
          initialSlots = [];
          for (let i = 0; i < len; i++) {
            const pinId = oldPins?.[i] ?? null;
            const cardId = oldSlots?.[i] ?? null;
            if (pinId != null) initialSlots.push({ type: 'pinned', projectId: pinId });
            else if (cardId != null) initialSlots.push({ type: 'manual', cardId });
            else initialSlots.push({ type: 'empty' });
          }
          writeLocalStorage(SLOTS_KEY, initialSlots);
        }
      }
      localStorage.removeItem(OLD_SLOTS_KEY);
      localStorage.removeItem(OLD_PINS_KEY);
    }
    this.slots = initialSlots ?? readLocalStorage<SlotState[]>(SLOTS_KEY, [{ type: 'empty' }]);
    this.slots = this.slots.length > 0 ? this.slots : [{ type: 'empty' }];
    this.columnCount = Math.max(1, readLocalStorage(COLUMN_COUNT_KEY, 1));
    this.projectFilter = readProjectFilter();
    makeAutoObservable<this, 'root' | 'prevResolved' | 'prevCardColumns' | 'cardsSeen'>(this, {
      root: false,
      prevResolved: false,
      prevCardColumns: false,
      cardsSeen: false,
    });
  }

  get cards(): Card[] {
    return Array.from(this.root.cards.cards.values());
  }

  get wheelActive(): boolean {
    return this.slots[0]?.type === 'empty';
  }

  get resolvedCards(): Map<number, number> {
    const lockedSlots = new Set<number>();
    if (this.focusedCardId != null) {
      for (let i = 0; i < this.slots.length; i++) {
        const slot = this.slots[i];
        const displayed =
          slot.type === 'manual'
            ? slot.cardId
            : (this.prevResolved.get(i) ?? (slot.type === 'pinned' ? (slot.cardId ?? null) : null));
        if (displayed === this.focusedCardId) {
          lockedSlots.add(i);
          break;
        }
      }
    }
    return resolvePinnedCards(
      this.slots,
      this.cards,
      this.prevResolved,
      this.projectFilter,
      lockedSlots.size > 0 ? lockedSlots : undefined,
    );
  }

  get hotseatCardId(): number | null {
    const slot = this.slots[0];
    if (slot == null) return null;
    return displayedSlotCardId(slot, 0, this.resolvedCards);
  }

  sync(): void {
    if (this.columnCount !== this.slots.length) {
      const next = applyColumnCountChange(this.slots, this.columnCount);
      if (next !== this.slots) this.saveSlots(next);
    }

    const cards = this.cards;
    if (cards.length > 0) this.cardsSeen = true;
    if (this.cardsSeen) {
      const existingIds = new Set(cards.map((c) => c.id));
      const next = applyEviction(this.slots, existingIds);
      if (next !== this.slots) this.saveSlots(next);
    }

    const resolved = this.resolvedCards;
    for (const [i, cardId] of resolved) {
      if (this.prevResolved.get(i) !== cardId) {
        this.flashSlot = i;
        break;
      }
    }
    this.prevResolved = new Map(resolved);

    const slotsToRecalc = findSlotsToRecalc(
      this.prevCardColumns,
      cards,
      this.slots,
      resolved,
      this.focusedCardId,
    );
    const nextCols = new Map<number, string>();
    for (const c of cards) nextCols.set(c.id, c.column);
    this.prevCardColumns = nextCols;

    if (slotsToRecalc.length === 0) return;

    const next = [...this.slots];
    let stateChanged = false;
    for (const i of slotsToRecalc) {
      this.prevResolved.delete(i);
      const slot = next[i];
      if (slot.type === 'pinned' && slot.cardId != null) {
        next[i] = { type: 'pinned', projectId: slot.projectId };
        stateChanged = true;
      }
    }

    if (stateChanged) this.saveSlots(next);
    else this.slots = [...this.slots];
  }

  setColumnCount(count: number): void {
    const next = Math.max(1, count);
    if (next === this.columnCount) return;
    this.columnCount = next;
    writeLocalStorage(COLUMN_COUNT_KEY, next);
    const slots = applyColumnCountChange(this.slots, next);
    if (slots !== this.slots) this.saveSlots(slots);
  }

  updateProjectFilter(update: ProjectFilter | ((prev: ProjectFilter) => ProjectFilter)): void {
    const next = typeof update === 'function' ? update(this.projectFilter) : update;
    this.projectFilter = next;
    writeProjectFilter(next);
  }

  setFocusedCardId(cardId: number | null): void {
    this.focusedCardId = cardId;
  }

  pinSlot(index: number, projectId: PinTarget): void {
    const next = applyPinSlot(this.slots, index, projectId);
    if (next !== this.slots) this.saveSlots(next);
  }

  closeSlot(index: number): void {
    const next = applyCloseSlot(this.slots, index);
    this.saveSlots(next);
    this.flashSlot = index;
  }

  releaseHotseat(): void {
    const next = applyReleaseHotseat(this.slots);
    if (next !== this.slots) {
      this.saveSlots(next);
      this.flashSlot = 0;
    }
  }

  unpinSlot(index: number): void {
    const next = applyUnpinSlot(this.slots, index);
    this.saveSlots(next);
  }

  selectCard(cardId: number): void {
    const next = applySelectCard(this.slots, cardId, this.cards, this.resolvedCards);
    if (next !== this.slots) this.saveSlots(next);
  }

  toggleWheel(): void {
    if (this.wheelActive) {
      const cardId = this.hotseatCardId;
      if (cardId == null) return;
      const next = [...this.slots];
      next[0] = { type: 'manual', cardId };
      this.saveSlots(next);
      return;
    }
    this.releaseHotseat();
  }

  dropCard(slotIndex: number, cardId: number, cardProjectId: number | null): void {
    const { slots, flashIndex } = applyDropCard(this.slots, slotIndex, cardId, cardProjectId);
    this.saveSlots(slots);
    if (flashIndex != null) this.flashSlot = flashIndex;
  }

  onCardCreated(cardId: number, projectId: number | null): void {
    const { slots, flashIndex } = applyOnCardCreated(this.slots, cardId, projectId);
    if (slots === this.slots) return;
    this.saveSlots(slots);
    if (flashIndex != null) this.flashSlot = flashIndex;
  }

  clearFlash(): void {
    this.flashSlot = null;
  }

  private saveSlots(next: SlotState[]): void {
    this.slots = next;
    writeLocalStorage(SLOTS_KEY, next);
  }
}
