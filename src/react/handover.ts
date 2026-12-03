import type { IslandStore } from "../core/store";
import type { IslandPosition } from "../core/types";

/**
 * Lets a toast take over the island's exact shape and give it back. Islands
 * register here; the toast engine looks one up, hides it, and starts from its box.
 */
const islands = new WeakMap<IslandStore, Set<HTMLElement>>();

/** Farther apart than this, a toast enters on its own instead of flying over. */
const MAX_DISTANCE = 120;

export function registerIsland(store: IslandStore, element: HTMLElement): () => void {
  let set = islands.get(store);
  if (!set) islands.set(store, (set = new Set()));
  set.add(element);
  return () => {
    set.delete(element);
  };
}

export interface IslandBox {
  left: number;
  top: number;
  width: number;
  height: number;
  radius: number;
}

export interface IslandHandover {
  island: HTMLElement;
  box: IslandBox;
}

/** The island that a toast at `position` near `slot` should grow out of, if it is on screen. */
export function claimIsland(store: IslandStore, position: IslandPosition, slot: DOMRect): IslandHandover | null {
  for (const island of islands.get(store) ?? []) {
    if (!island.isConnected || island.getAttribute("data-position") !== position) continue;
    // No fade and no scale: the toast stands in for the island from this frame on.
    island.setAttribute("data-handover", "");
    const rect = island.getBoundingClientRect();
    const dx = rect.left + rect.width / 2 - (slot.left + slot.width / 2);
    const bottom = position.startsWith("bottom-");
    const dy = bottom ? rect.bottom - slot.bottom : rect.top - slot.top;
    if (rect.width > 0 && rect.height > 0 && Math.abs(dy) <= MAX_DISTANCE && (Math.abs(dx) <= MAX_DISTANCE || !position.endsWith("-center"))) {
      return { island, box: { left: rect.left, top: rect.top, width: rect.width, height: rect.height, radius: visibleRadius(island, rect, bottom) } };
    }
    island.removeAttribute("data-handover");
  }
  return null;
}

/** The radius you can see, on the edge that is never docked. */
function visibleRadius(island: HTMLElement, rect: DOMRect, bottom: boolean): number {
  const cs = getComputedStyle(island);
  return Math.min(parseFloat(bottom ? cs.borderTopLeftRadius : cs.borderBottomLeftRadius) || 0, rect.width / 2, rect.height / 2);
}

/** Give the island back without a fade: the toast already has its shape. */
export function releaseIsland(island: HTMLElement): void {
  // Read a style so the shown state is in place before transitions come back.
  void getComputedStyle(island).opacity;
  island.removeAttribute("data-handover");
}

/** A picture of the island's content that fades over the toast while the shape morphs. */
export function createGhost(island: HTMLElement): HTMLElement | null {
  const content = island.querySelector<HTMLElement>("[data-island-content]");
  const bar = island.querySelector<HTMLElement>("[data-island-bar]");
  if (!content || !bar) return null;
  const copy = content.cloneNode(true) as HTMLElement;
  for (const element of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    element.removeAttribute("id");
    element.removeAttribute("name");
    element.removeAttribute("aria-live");
    if (element.getAttribute("role") === "status") element.removeAttribute("role");
  }
  const barCopy = copy.querySelector<HTMLElement>("[data-island-bar]");
  if (barCopy) {
    const cs = getComputedStyle(bar);
    barCopy.style.width = cs.width;
    barCopy.style.maxWidth = "none";
    barCopy.style.alignSelf = cs.alignSelf;
  }
  const ghost = document.createElement("div");
  ghost.setAttribute("data-island-ghost", "");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  const size = getComputedStyle(content);
  copy.style.width = size.width;
  copy.style.height = size.height;
  ghost.append(copy);
  return ghost;
}
