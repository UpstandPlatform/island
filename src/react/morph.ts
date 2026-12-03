import { useCallback, useEffect, useRef, type RefObject } from "react";

import type { IslandMotionAdapter, IslandMotionChannel } from "../core/motion";
import { getPositionEdges, type IslandMode, type IslandPosition } from "../core/types";
import { useIsomorphicLayoutEffect, useMotionController, type MotionController } from "./hooks";

const CORNERS = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"] as const;

interface Box {
  width: number;
  height: number;
  radii: number[];
}

function readBox(outer: HTMLElement): Box {
  const cs = getComputedStyle(outer);
  const width = parseFloat(cs.width) || 0;
  const height = parseFloat(cs.height) || 0;
  // The radius you can see: `9999px` on a 40px bar is 20px.
  const radii = CORNERS.map((corner) => Math.min(parseFloat(cs[corner]) || 0, width / 2, height / 2));
  return { width, height, radii };
}

/**
 * Springs the capsule's width, height and corners between layouts. Content is
 * laid out at its final size and revealed, so text never stretches. Every
 * change starts from the live size and speed, so it can be interrupted freely.
 */
export function useIslandMorph({
  outerRef,
  contentRef,
  panelRef,
  adapter,
  enabled,
  open,
  paused,
  onSettled,
}: {
  outerRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLElement | null>;
  adapter: IslandMotionAdapter;
  enabled: boolean;
  open: boolean;
  /** A toast covers the island: rest at the final size instead of springing unseen. */
  paused: boolean;
  onSettled: () => void;
}): void {
  const readyRef = useRef(false);
  const targetRef = useRef<Box>({ width: 0, height: 0, radii: [0, 0, 0, 0] });
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const openRef = useRef(open);
  openRef.current = open;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const motionRef = useRef<MotionController | null>(null);

  const clear = useCallback((outer: HTMLElement) => {
    outer.removeAttribute("data-morphing");
    outer.style.width = "";
    outer.style.height = "";
    for (const corner of CORNERS) outer.style[corner] = "";
  }, []);

  const write = useCallback((outer: HTMLElement) => {
    const ctrl = motionRef.current;
    if (!ctrl) return;
    outer.setAttribute("data-morphing", "");
    const width = Math.max(0, ctrl.get("w"));
    const height = Math.max(0, ctrl.get("h"));
    outer.style.width = `${width.toFixed(2)}px`;
    outer.style.height = `${height.toFixed(2)}px`;
    CORNERS.forEach((corner, i) => {
      outer.style[corner] = `${Math.max(0, ctrl.get(`r${i}`)).toFixed(2)}px`;
    });
  }, []);

  const applyFrame = useCallback(() => {
    const outer = outerRef.current;
    if (outer && readyRef.current && motionRef.current?.isRunning()) write(outer);
  }, [outerRef, write]);

  const motion = useMotionController(adapter, applyFrame);
  motionRef.current = motion;

  /** Measure the layout the content wants now and spring to it. */
  const retarget = useCallback(() => {
    const outer = outerRef.current;
    if (!outer) return;
    const running = motion.isRunning();
    clear(outer);
    const next = readBox(outer);
    const panel = panelRef.current;
    if (panel && openRef.current) {
      outer.style.setProperty("--island-panel-width", `${panel.offsetWidth}px`);
      outer.style.setProperty("--island-panel-height", `${panel.offsetHeight}px`);
    }
    if (next.width <= 0 || next.height <= 0) return;
    const previous = targetRef.current;
    targetRef.current = next;
    if (!readyRef.current || pausedRef.current) {
      readyRef.current = true;
      motion.setImmediate("w", next.width);
      motion.setImmediate("h", next.height);
      next.radii.forEach((radius, i) => motion.setImmediate(`r${i}`, radius));
      settledRef.current();
      return;
    }
    const differs = Math.abs(next.width - previous.width) >= 0.4 || Math.abs(next.height - previous.height) >= 0.4 || next.radii.some((radius, i) => Math.abs(radius - (previous.radii[i] ?? 0)) >= 0.4);
    if (!differs) {
      if (running) write(outer);
      else settledRef.current();
      return;
    }
    const channel: IslandMotionChannel = next.height > previous.height + 1 ? "expand" : next.height < previous.height - 1 || next.width < previous.width ? "collapse" : "morph";
    const onComplete = () => {
      if (motion.isRunning()) return;
      // Content may have changed on the way: measure once more, without our sizes.
      queueMicrotask(() => {
        if (!motion.isRunning() && readyRef.current) retarget();
      });
    };
    motion.animateTo("w", next.width, channel, { onComplete });
    motion.animateTo("h", next.height, channel, { onComplete });
    next.radii.forEach((radius, i) => motion.animateTo(`r${i}`, radius, channel, { onComplete }));
    if (motion.isRunning()) write(outer);
  }, [clear, motion, outerRef, panelRef, write]);

  useIsomorphicLayoutEffect(() => {
    const outer = outerRef.current;
    const content = contentRef.current;
    if (!enabled || !outer || !content || typeof getComputedStyle !== "function") {
      motion.stopAll();
      readyRef.current = false;
      if (outer) clear(outer);
      settledRef.current();
      return;
    }
    // Changes inside the capsule that do not re-render it (a title in a child component).
    const resize = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          if (!motion.isRunning()) retarget();
        })
      : null;
    resize?.observe(content);
    const mutations = typeof MutationObserver === "function" ? new MutationObserver(retarget) : null;
    mutations?.observe(content, { childList: true, characterData: true, subtree: true });
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
      motion.stopAll();
      readyRef.current = false;
      clear(outer);
    };
  }, [enabled, adapter, outerRef, contentRef, motion, clear, retarget]);

  // Before paint, so a new layout is never seen at its final size first.
  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    if (!paused) {
      retarget();
      return;
    }
    // After this commit: the toast first reads the size you see right now.
    let live = true;
    queueMicrotask(() => {
      if (live && pausedRef.current && readyRef.current) retarget();
    });
    return () => {
      live = false;
    };
  });
}

/**
 * Springs the island from where it was to where a new position puts it.
 * Moves `ref`; follows the box of `boxRef` inside it.
 */
export function useIslandFlip(
  ref: RefObject<HTMLElement | null>,
  boxRef: RefObject<HTMLElement | null>,
  adapter: IslandMotionAdapter,
  position: IslandPosition,
  mode: IslandMode,
): void {
  const lastRef = useRef<{ position: IslandPosition; mode: IslandMode; rect: DOMRect } | null>(null);
  const motionRef = useRef<MotionController | null>(null);
  const applyFrame = useCallback(() => {
    const element = ref.current;
    const ctrl = motionRef.current;
    if (!element || !ctrl) return;
    element.style.translate = ctrl.isRunning() ? `${ctrl.get("x").toFixed(2)}px ${ctrl.get("y").toFixed(2)}px` : "";
  }, [ref]);
  const motion = useMotionController(adapter, applyFrame);
  motionRef.current = motion;

  const read = useCallback((): DOMRect | null => {
    const rect = boxRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? rect : null;
  }, [boxRef]);

  useIsomorphicLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const last = lastRef.current;
    if (last && (last.position !== position || last.mode !== mode) && !adapter.reduced) {
      // `rect` is the resting place; add how far an unfinished move still was from it.
      const restX = motion.isRunning() ? motion.get("x") : 0;
      const restY = motion.isRunning() ? motion.get("y") : 0;
      element.style.translate = "";
      const rect = read();
      if (!rect) return;
      const was = getPositionEdges(last.position);
      const left = was.horizontal === "left"
        ? last.rect.left
        : was.horizontal === "right"
          ? last.rect.right - rect.width
          : last.rect.left + (last.rect.width - rect.width) / 2;
      const top = was.vertical === "top" ? last.rect.top : last.rect.bottom - rect.height;
      const x = left + restX - rect.left;
      const y = top + restY - rect.top;
      motion.animateTo("x", x, "morph", { immediate: true });
      motion.animateTo("y", y, "morph", { immediate: true });
      motion.animateTo("x", 0, "morph");
      motion.animateTo("y", 0, "morph");
      element.style.translate = `${x.toFixed(2)}px ${y.toFixed(2)}px`;
      lastRef.current = { position, mode, rect };
      // The panel moves to the other side of the bar: fade instead of a jump cut.
      const content = boxRef.current?.querySelector("[data-island-content]");
      if (was.vertical !== getPositionEdges(position).vertical && boxRef.current?.hasAttribute("data-open")) {
        content?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });
      }
      return;
    }
    if (motion.isRunning()) return;
    const rect = read();
    if (rect) lastRef.current = { position, mode, rect };
  });

  useEffect(() => {
    const onResize = () => {
      if (motion.isRunning() || !lastRef.current) return;
      const rect = read();
      if (rect) lastRef.current = { ...lastRef.current, rect };
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [motion, read]);
}
