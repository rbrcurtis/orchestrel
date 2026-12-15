import { useState, useEffect, useRef } from 'react';
import { resolvePinnedCards, type SlotState, type PinTarget } from './resolve-pin';
import type { ProjectFilter } from './project-filter';
import type { Card } from '../../src/shared/ws-protocol';

const SLOTS_KEY = 'dispatcher-slots';
const OLD_SLOTS_KEY = 'dispatcher-column-slots';
const OLD_PINS_KEY = 'dispatcher-column-pins';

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
  localStorage.setItem(key, JSON.stringify(value));
}

function migrateSlots(): SlotState[] | null {
  if (typeof window === 'undefined') return null;
  if (localStorage.getItem(SLOTS_KEY) != null) {
    localStorage.removeItem(OLD_SLOTS_KEY);
    localStorage.removeItem(OLD_PINS_KEY);
    return null;
  }
  const oldSlots = readLocalStorage<(number | null)[] | null>(OLD_SLOTS_KEY, null);
  const oldPins = readLocalStorage<(number | null)[] | null>(OLD_PINS_KEY, null);
  if (oldSlots == null && oldPins == null) return null;

  const len = Math.max(oldSlots?.length ?? 0, oldPins?.length ?? 0);
  const result: SlotState[] = [];
  for (let i = 0; i < len; i++) {
    const pinId = oldPins?.[i] ?? null;
    const cardId = oldSlots?.[i] ?? null;
    if (pinId != null) {
      result.push({ type: 'pinned', projectId: pinId });
    } else if (cardId != null) {
      result.push({ type: 'manual', cardId });
    } else {
      result.push({ type: 'empty' });
    }
  }

  localStorage.removeItem(OLD_SLOTS_KEY);
  localStorage.removeItem(OLD_PINS_KEY);
  return result;
}

export function applySelectCard(
  slots: SlotState[],
  cardId: number,
  cards: Card[],
  resolvedCards: Map<number, number>,
): SlotState[] {
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const displayed =
      slot.type === 'manual'
        ? slot.cardId
        : slot.type === 'pinned'
          ? (resolvedCards.get(i) ?? slot.cardId ?? null)
          : (resolvedCards.get(i) ?? null);
    if (displayed === cardId) return slots;
  }

  const card = cards.find((c) => c.id === cardId);
  const projectId = card?.projectId ?? null;
  const next = [...slots];

  if (projectId != null) {
    for (let i = 1; i < next.length; i++) {
      const slot = next[i];
      if (
        slot.type === 'pinned' &&
        slot.projectId === projectId &&
        resolvedCards.get(i) == null &&
        slot.cardId == null
      ) {
        next[i] = { type: 'pinned', projectId, cardId };
        return next;
      }
    }
  }

  const emptyIdx = next.findIndex((s, i) => i >= 1 && s.type === 'empty');
  const targetIdx = emptyIdx >= 0 ? emptyIdx : 0;
  next[targetIdx] = { type: 'manual', cardId };
  return next;
}

export function applyDropCard(
  slots: SlotState[],
  slotIndex: number,
  cardId: number,
  cardProjectId: number | null,
): { slots: SlotState[]; flashIndex: number | null } {
  const next = [...slots];

  for (let i = 0; i < next.length; i++) {
    if (i === slotIndex) continue;
    const slot = next[i];
    if (slot.type === 'manual' && slot.cardId === cardId) {
      next[i] = { type: 'empty' };
    } else if (slot.type === 'pinned' && slot.cardId === cardId) {
      next[i] = { type: 'pinned', projectId: slot.projectId };
    }
  }

  const target = slots[slotIndex];
  if (target.type === 'pinned' && cardProjectId === target.projectId) {
    next[slotIndex] = { type: 'pinned', projectId: target.projectId, cardId };
  } else {
    next[slotIndex] = { type: 'manual', cardId };
  }

  return { slots: next, flashIndex: slotIndex };
}

export function applyCloseSlot(slots: SlotState[], index: number): SlotState[] {
  const next = [...slots];
  const slot = slots[index];
  if (slot.type === 'pinned') {
    next[index] = { type: 'pinned', projectId: slot.projectId };
  } else {
    next[index] = { type: 'empty' };
  }
  return next;
}

export function applyUnpinSlot(slots: SlotState[], index: number): SlotState[] {
  const next = [...slots];
  next[index] = { type: 'empty' };
  return next;
}

export function applyPinSlot(slots: SlotState[], index: number, projectId: PinTarget): SlotState[] {
  if (index === 0) return slots;
  const next = [...slots];
  next[index] = { type: 'pinned', projectId };
  return next;
}

export function applyOnCardCreated(
  slots: SlotState[],
  cardId: number,
  projectId: number | null,
): { slots: SlotState[]; flashIndex: number | null } {
  if (projectId != null && slots.some((s) => s.type === 'pinned' && s.projectId === projectId)) {
    return { slots, flashIndex: null };
  }
  const next = [...slots];
  next[0] = { type: 'empty' };
  return { slots: next, flashIndex: null };
}

export function applyReleaseHotseat(slots: SlotState[]): SlotState[] {
  if (slots[0]?.type === 'empty') return slots;
  const next = [...slots];
  next[0] = { type: 'empty' };
  return next;
}

export function applyEviction(slots: SlotState[], existingCardIds: Set<number>): SlotState[] {
  let changed = false;
  const next = slots.map((slot) => {
    if (slot.type === 'manual' && !existingCardIds.has(slot.cardId)) {
      changed = true;
      return { type: 'empty' as const };
    }
    if (slot.type === 'pinned' && slot.cardId != null && !existingCardIds.has(slot.cardId)) {
      changed = true;
      return { type: 'pinned' as const, projectId: slot.projectId };
    }
    return slot;
  });
  return changed ? next : slots;
}

export function applyColumnCountChange(slots: SlotState[], newCount: number): SlotState[] {
  if (slots.length === newCount) return slots;
  if (slots.length < newCount) {
    const padding: SlotState[] = Array(newCount - slots.length).fill({ type: 'empty' as const });
    return [...slots, ...padding];
  }
  const toDrop = slots.length - newCount;
  const dropIndices = new Set<number>();
  const dropOrder: number[][] = [[], [], []];
  for (let i = slots.length - 1; i >= 1; i--) {
    const slot = slots[i];
    if (slot.type === 'empty') dropOrder[0].push(i);
    else if (slot.type === 'manual') dropOrder[1].push(i);
    else dropOrder[2].push(i);
  }
  for (const group of dropOrder) {
    for (const idx of group) {
      if (dropIndices.size >= toDrop) break;
      dropIndices.add(idx);
    }
    if (dropIndices.size >= toDrop) break;
  }
  return slots.filter((_, i) => !dropIndices.has(i));
}

/**
 * Detect which slots should recalc based on card column transitions.
 *
 * Trigger: any card changes between review ↔ running.
 * Per-slot conditions (all must be true):
 *   1. Slot is pinned (including hotseat virtual pin at slot 0 when empty)
 *   2. Currently displayed card in the slot is running
 *   3. The changed card's project matches the slot's pin
 *   4. The slot is not focused (user not typing)
 *   5. A review card is available for this pin (avoids running→running swaps)
 *
 * Returns array of slot indices that should have sticky cleared.
 */
export function findSlotsToRecalc(
  prevColumns: Map<number, string>,
  cards: Card[],
  slots: SlotState[],
  currentResolved: Map<number, number>,
  focusedCardId: number | null,
): number[] {
  const changed: Card[] = [];
  const cardById = new Map<number, Card>();
  for (const c of cards) {
    cardById.set(c.id, c);
    const prev = prevColumns.get(c.id);
    if (!prev) continue;
    if ((prev === 'review' && c.column === 'running') || (prev === 'running' && c.column === 'review')) {
      changed.push(c);
    }
  }

  if (changed.length === 0) return [];

  const usedCardIds = new Set<number>();
  for (const slot of slots) {
    if (slot.type === 'manual') usedCardIds.add(slot.cardId);
    else if (slot.type === 'pinned' && slot.cardId != null) usedCardIds.add(slot.cardId);
  }
  for (const [, cardId] of currentResolved) usedCardIds.add(cardId);

  const result = new Set<number>();

  for (const changedCard of changed) {
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];

      const isPinned = slot.type === 'pinned' || (i === 0 && slot.type === 'empty');
      if (!isPinned) continue;

      const displayedCardId =
        slot.type === 'pinned' ? (currentResolved.get(i) ?? slot.cardId ?? null) : (currentResolved.get(i) ?? null);
      if (displayedCardId == null) continue;

      if (displayedCardId === focusedCardId) continue;

      const displayedCard = cardById.get(displayedCardId);
      if (!displayedCard || displayedCard.column !== 'running') continue;

      const pinProjectId = slot.type === 'pinned' ? slot.projectId : 'all';
      if (pinProjectId !== 'all' && changedCard.projectId !== pinProjectId) continue;

      const hasReview = cards.some(
        (c) =>
          c.column === 'review' &&
          c.projectId != null &&
          c.id !== displayedCardId &&
          !usedCardIds.has(c.id) &&
          (pinProjectId === 'all' || c.projectId === pinProjectId),
      );
      if (!hasReview) continue;

      result.add(i);
    }
  }

  return [...result];
}

export type UseSlotsResult = {
  slots: SlotState[];
  resolvedCards: Map<number, number>;
  pinSlot: (index: number, projectId: PinTarget) => void;
  closeSlot: (index: number) => void;
  releaseHotseat: () => void;
  unpinSlot: (index: number) => void;
  selectCard: (cardId: number) => void;
  dropCard: (slotIndex: number, cardId: number, cardProjectId: number | null) => void;
  onCardCreated: (cardId: number, projectId: number | null) => void;
  flashSlot: number | null;
  clearFlash: () => void;
};

export function useSlots(
  columnCount: number,
  cards: Card[],
  projectFilter?: ProjectFilter,
  focusedCardId?: number | null,
  frozenHotseatCardId?: number | null,
): UseSlotsResult {
  const [slots, setSlots] = useState<SlotState[]>(() => {
    const migrated = migrateSlots();
    if (migrated) {
      writeLocalStorage(SLOTS_KEY, migrated);
      return migrated;
    }
    return readLocalStorage<SlotState[]>(SLOTS_KEY, [{ type: 'empty' }]);
  });

  const [flashSlot, setFlashSlot] = useState<number | null>(null);
  const cardsSeenRef = useRef(cards.length > 0);
  if (cards.length > 0) cardsSeenRef.current = true;

  useEffect(() => {
    setSlots((prev) => {
      const next = applyColumnCountChange(prev, columnCount);
      if (next === prev) return prev;
      writeLocalStorage(SLOTS_KEY, next);
      return next;
    });
  }, [columnCount]);

  useEffect(() => {
    if (!cardsSeenRef.current) return;
    const existingIds = new Set(cards.map((c) => c.id));
    setSlots((prev) => {
      const next = applyEviction(prev, existingIds);
      if (next === prev) return prev;
      writeLocalStorage(SLOTS_KEY, next);
      return next;
    });
  });

  const prevResolvedRef = useRef<Map<number, number>>(new Map());
  const prevCardColumnsRef = useRef<Map<number, string>>(new Map());

  const lockedSlots = new Set<number>();
  if (focusedCardId != null) {
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const displayed =
        slot.type === 'manual'
          ? slot.cardId
          : (prevResolvedRef.current.get(i) ?? (slot.type === 'pinned' ? (slot.cardId ?? null) : null));
      if (displayed === focusedCardId) {
        lockedSlots.add(i);
        break;
      }
    }
  }
  if (frozenHotseatCardId != null && slots[0]?.type !== 'manual') lockedSlots.add(0);

  const currentDisplayed =
    frozenHotseatCardId != null && slots[0]?.type !== 'manual'
      ? new Map(prevResolvedRef.current).set(0, frozenHotseatCardId)
      : prevResolvedRef.current;
  const resolvedCards = resolvePinnedCards(
    slots,
    cards,
    currentDisplayed,
    projectFilter,
    lockedSlots.size > 0 ? lockedSlots : undefined,
  );
  useEffect(() => {
    for (const [i, cardId] of resolvedCards) {
      if (prevResolvedRef.current.get(i) !== cardId) {
        setFlashSlot(i);
        break;
      }
    }
    prevResolvedRef.current = new Map(resolvedCards);
  });

  useEffect(() => {
    const slotsToRecalc = findSlotsToRecalc(
      prevCardColumnsRef.current,
      cards,
      slots,
      resolvedCards,
      focusedCardId ?? null,
    );

    const nextCols = new Map<number, string>();
    for (const c of cards) nextCols.set(c.id, c.column);
    prevCardColumnsRef.current = nextCols;

    if (slotsToRecalc.length === 0) return;

    const next = [...slots];
    let stateChanged = false;
    for (const i of slotsToRecalc) {
      prevResolvedRef.current.delete(i);
      const slot = next[i];
      if (slot.type === 'pinned' && slot.cardId != null) {
        next[i] = { type: 'pinned', projectId: slot.projectId };
        stateChanged = true;
      }
    }

    if (stateChanged) {
      setSlots(next);
      writeLocalStorage(SLOTS_KEY, next);
    } else {
      setSlots((prev) => [...prev]);
    }
  });

  function pinSlot(index: number, projectId: PinTarget) {
    const next = applyPinSlot(slots, index, projectId);
    if (next === slots) return;
    setSlots(next);
    writeLocalStorage(SLOTS_KEY, next);
  }

  function closeSlot(index: number) {
    const next = applyCloseSlot(slots, index);
    setSlots(next);
    writeLocalStorage(SLOTS_KEY, next);
    setFlashSlot(index);
  }

  function releaseHotseat() {
    const next = applyReleaseHotseat(slots);
    if (next !== slots) {
      setSlots(next);
      writeLocalStorage(SLOTS_KEY, next);
      setFlashSlot(0);
    }
  }

  function unpinSlot(index: number) {
    const next = applyUnpinSlot(slots, index);
    setSlots(next);
    writeLocalStorage(SLOTS_KEY, next);
  }

  function selectCard(cardId: number) {
    const next = applySelectCard(slots, cardId, cards, resolvedCards);
    if (next !== slots) {
      setSlots(next);
      writeLocalStorage(SLOTS_KEY, next);
    }
  }

  function dropCard(slotIndex: number, cardId: number, cardProjectId: number | null) {
    const { slots: next, flashIndex } = applyDropCard(slots, slotIndex, cardId, cardProjectId);
    setSlots(next);
    writeLocalStorage(SLOTS_KEY, next);
    if (flashIndex != null) setFlashSlot(flashIndex);
  }

  function onCardCreated(cardId: number, projectId: number | null) {
    const { slots: next, flashIndex } = applyOnCardCreated(slots, cardId, projectId);
    if (next === slots) return;
    setSlots(next);
    writeLocalStorage(SLOTS_KEY, next);
    if (flashIndex != null) setFlashSlot(flashIndex);
  }

  return {
    slots,
    resolvedCards,
    pinSlot,
    closeSlot,
    releaseHotseat,
    unpinSlot,
    selectCard,
    dropCard,
    onCardCreated,
    flashSlot,
    clearFlash: () => setFlashSlot(null),
  };
}
