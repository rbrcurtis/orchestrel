import type { SlotState, PinTarget } from './resolve-pin';
import type { Card } from '../../src/shared/ws-protocol';

export function displayedSlotCardId(
  slot: SlotState,
  idx: number,
  resolvedCards: Map<number, number>,
): number | null {
  return slot.type === 'manual'
    ? slot.cardId
    : (resolvedCards.get(idx) ?? (slot.type === 'pinned' ? (slot.cardId ?? null) : null));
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
