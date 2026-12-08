/**
 * The shelf on this device: localStorage, wrapped because storage can be
 * missing or throw (private windows, blocked site data). Never throws.
 */
import type { ShelfItem } from '@voice-coder/middleware';
import type { ShelfStore } from './controller.ts';

export const SHELF_KEY = 'voice-coder.shelf.v1';

export function localShelfStore(storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage): ShelfStore {
  return {
    load() {
      try {
        const raw = storage?.getItem(SHELF_KEY);
        const data: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(data) ? data.filter((i): i is ShelfItem => !!i && typeof i.text === 'string' && typeof i.at === 'number').map((i) => ({ text: i.text, at: i.at, turnId: typeof i.turnId === 'string' ? i.turnId : null })) : [];
      } catch {
        return [];
      }
    },
    save(items) {
      try {
        storage?.setItem(SHELF_KEY, JSON.stringify(items));
      } catch {
        /* full or blocked: keep working in memory */
      }
    },
  };
}
