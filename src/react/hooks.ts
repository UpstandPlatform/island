import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import type { IslandMotionAdapter, IslandMotionChannel, IslandMotionHandle } from "../core/motion";
import type { IslandDirection, IslandTheme } from "../core/types";

export const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

/** Subscribes safely to `prefers-reduced-motion: reduce`; always `false` during SSR. */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  return reduced;
}

/**
 * Resolve reading direction (`"ltr"` | `"rtl"`). When `dir === "auto"`, follows
 * the nearest `[dir]` ancestor or `document.documentElement` and reacts live to
 * attribute mutations while staying SSR-safe (`"ltr"` on server).
 */
export function useResolvedDirection(
  dir: IslandDirection = "auto",
  ref?: RefObject<HTMLElement | null>,
): "ltr" | "rtl" {
  const [observed, setObserved] = useState<"ltr" | "rtl">("ltr");

  useIsomorphicLayoutEffect(() => {
    if (dir === "ltr" || dir === "rtl") return;
    if (typeof document === "undefined") return;

    const readDirection = (): "ltr" | "rtl" => {
      const el = ref?.current;
      const scoped = el?.closest("[dir]") as HTMLElement | null;
      const attr = scoped?.getAttribute("dir")?.toLowerCase() ?? document.documentElement.getAttribute("dir")?.toLowerCase();
      if (attr === "rtl") return "rtl";
      if (attr === "ltr") return "ltr";
      const target = el ?? document.documentElement;
      if (typeof getComputedStyle === "function" && target) {
        return getComputedStyle(target).direction === "rtl" ? "rtl" : "ltr";
      }
      return "ltr";
    };

    const sync = () => {
      const next = readDirection();
      setObserved((prev) => (prev === next ? prev : next));
    };

    sync();

    if (typeof MutationObserver !== "function") return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["dir"] });
    const scoped = ref?.current?.closest("[dir]");
    if (scoped && scoped !== document.documentElement) {
      observer.observe(scoped, { attributes: true, attributeFilter: ["dir"] });
    }
    return () => observer.disconnect();
  }, [dir, ref]);

  return dir === "rtl" ? "rtl" : dir === "ltr" ? "ltr" : observed;
}

/**
 * Resolve whether the active surface should use dark or light styling, honoring
 * explicit `theme`, ancestor `[data-island-theme]`, and OS `prefers-color-scheme`.
 */
export function useResolvedDarkTheme(
  theme: IslandTheme | "inherit" = "dark",
  ref?: RefObject<HTMLElement | null>,
  /** Set to false while the element behind `ref` is not mounted. */
  mounted = true,
): boolean {
  const [isDark, setIsDark] = useState(() => theme !== "light");

  useIsomorphicLayoutEffect(() => {
    if (theme === "dark" || theme === "light" || typeof window === "undefined") return;

    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const sync = () => {
      const scope = ref?.current?.closest("[data-island-theme]")?.getAttribute("data-island-theme");
      if (scope === "light" || scope === "dark") setIsDark(scope === "dark");
      // With no theme anywhere, the stylesheet stays dark whatever the OS prefers.
      else if (theme === "inherit" && scope !== "system") setIsDark(true);
      else setIsDark(mq ? mq.matches : true);
    };
    sync();

    const observer = typeof MutationObserver === "function" ? new MutationObserver(sync) : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-island-theme"],
      subtree: true,
    });
    if (mq && typeof mq.addEventListener === "function") mq.addEventListener("change", sync);
    else mq?.addListener(sync);
    return () => {
      observer?.disconnect();
      if (mq && typeof mq.removeEventListener === "function") mq.removeEventListener("change", sync);
      else mq?.removeListener(sync);
    };
  }, [theme, ref, mounted]);

  return theme === "dark" ? true : theme === "light" ? false : isDark;
}

interface MotionSlot {
  value: number;
  velocity: number;
  target: number;
  handle: IslandMotionHandle | null;
}

export interface MotionController {
  get: (key: string, fallback?: number) => number;
  setImmediate: (key: string, value: number) => void;
  animateTo: (
    key: string,
    target: number,
    channel: IslandMotionChannel,
    options?: { immediate?: boolean; initialFrom?: number; onComplete?: () => void },
  ) => void;
  isRunning: (key?: string) => boolean;
  stopAll: () => void;
}

/**
 * Manages named 120Hz animated channels driven by a pluggable `IslandMotionAdapter`.
 * Preserves live instantaneous velocity across mid-flight target interruptions
 * and pushes updates via `onFrame` with zero React re-renders per frame.
 */
export function useMotionController(adapter: IslandMotionAdapter, onFrame: () => void): MotionController {
  const slotsRef = useRef(new Map<string, MotionSlot>());
  const adapterRef = useRef(adapter);
  const frameRef = useRef(onFrame);
  const framePendingRef = useRef(false);

  adapterRef.current = adapter;
  frameRef.current = onFrame;

  // Several channels of one animation (for example body height + header shift)
  // can tick on the same display frame. Flush one DOM update after the shared
  // rAF loop finishes instead of rebuilding toast geometry once per channel.
  const scheduleFrame = useCallback(() => {
    if (framePendingRef.current) return;
    framePendingRef.current = true;
    queueMicrotask(() => {
      framePendingRef.current = false;
      frameRef.current();
    });
  }, []);

  const stopSlot = (slot: MotionSlot) => {
    slot.handle?.stop();
    slot.handle = null;
  };

  const stopAll = useCallback(() => {
    for (const slot of slotsRef.current.values()) stopSlot(slot);
  }, []);

  useEffect(() => stopAll, [stopAll]);

  const get = useCallback((key: string, fallback = 0): number => {
    const existing = slotsRef.current.get(key);
    return existing ? existing.value : fallback;
  }, []);

  const setImmediate = useCallback((key: string, value: number) => {
    let slot = slotsRef.current.get(key);
    if (!slot) {
      slot = { value, velocity: 0, target: value, handle: null };
      slotsRef.current.set(key, slot);
    } else {
      stopSlot(slot);
      slot.value = value;
      slot.target = value;
      slot.velocity = 0;
    }
  }, []);

  const animateTo = useCallback(
    (
      key: string,
      target: number,
      channel: IslandMotionChannel,
      options: { immediate?: boolean; initialFrom?: number; onComplete?: () => void } = {},
    ) => {
      const currentAdapter = adapterRef.current;
      let slot = slotsRef.current.get(key);
      if (!slot) {
        const start = options.initialFrom ?? target;
        slot = { value: start, velocity: 0, target, handle: null };
        slotsRef.current.set(key, slot);
      }

      if (options.immediate || currentAdapter.reduced) {
        stopSlot(slot);
        slot.value = target;
        slot.target = target;
        slot.velocity = 0;
        scheduleFrame();
        options.onComplete?.();
        return;
      }

      // Already heading cleanly to this target with negligible delta.
      if (slot.handle && Math.abs(slot.target - target) < 0.05) {
        return;
      }
      if (!slot.handle && Math.abs(slot.value - target) < 0.05 && Math.abs(slot.velocity) < 0.05) {
        slot.value = target;
        slot.target = target;
        slot.velocity = 0;
        scheduleFrame();
        options.onComplete?.();
        return;
      }

      stopSlot(slot);
      slot.target = target;
      const activeSlot = slot;
      let completedSync = false;

      const handle = currentAdapter.animate({
        from: activeSlot.value,
        to: target,
        velocity: activeSlot.velocity,
        channel,
        onUpdate(value, velocity) {
          activeSlot.value = value;
          activeSlot.velocity = velocity;
          scheduleFrame();
        },
        onComplete() {
          completedSync = true;
          activeSlot.handle = null;
          activeSlot.value = target;
          activeSlot.velocity = 0;
          scheduleFrame();
          options.onComplete?.();
        },
      });

      if (!completedSync) {
        activeSlot.handle = handle;
      }
    },
    [scheduleFrame],
  );

  const isRunning = useCallback((key?: string) => {
    if (key !== undefined) return Boolean(slotsRef.current.get(key)?.handle);
    for (const slot of slotsRef.current.values()) {
      if (slot.handle) return true;
    }
    return false;
  }, []);

  const controllerRef = useRef<MotionController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = { get, setImmediate, animateTo, isRunning, stopAll };
  }
  return controllerRef.current;
}
