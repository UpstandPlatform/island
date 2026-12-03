import {
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";

import type { IslandMotionInput } from "../core/motion";
import {
  getPositionEdges,
  type IslandDirection,
  type IslandGlassOptions,
  type IslandMode,
  type IslandPosition,
  type IslandSurface,
  type IslandTheme,
  type IslandVisibility,
} from "../core/types";
import {
  useIsland,
  useIslandConfig,
  useIslandDirection,
  useIslandLayoutField,
  useIslandMotion,
  useIslandStore,
  useIslandToastActive,
} from "./context";
import { IslandGlassBackdrop } from "./glass";
import { registerIsland } from "./handover";
import { useIsomorphicLayoutEffect, useResolvedDarkTheme } from "./hooks";
import { useIslandFlip, useIslandMorph } from "./morph";

export interface IslandProps extends Omit<HTMLAttributes<HTMLDivElement>, "title" | "dir"> {
  /** Start slot: back button, avatar… */
  leading?: ReactNode;
  /** Title; while busy it crossfades to the busy label. Ignored when `children` is given. */
  title?: ReactNode;
  /** Small chip after the title. Ignored when `children` is given. */
  badge?: ReactNode;
  /** End slot: profile, page action… */
  trailing?: ReactNode;
  /** `"auto"` (default) sweeps a bar along the lower edge while busy. */
  progress?: boolean | "auto";
  /** Content revealed below (or above when bottom-positioned) when `open`. */
  expanded?: ReactNode;
  open?: boolean;
  /** Fade and stretch out while a toast owns the island. Default `true`. */
  hideOnToast?: boolean;
  /** Screen-reader text while busy without a label (the package ships no strings). */
  busyFallbackLabel?: string;
  /** Anchor position used for expansion direction and origin. Inherits from provider/store. */
  position?: IslandPosition;
  /** Presentation mode: `"floating"` capsule or edge-attached `"dock"`. */
  mode?: IslandMode;
  /** Surface material: `"solid"` or live refractive `"liquid-glass"`. */
  surface?: IslandSurface;
  /** Tuning options when `surface="liquid-glass"`. */
  glass?: IslandGlassOptions;
  /** Motion preset (`"bouncy"`, `"smooth"`, `"snappy"`, `"elastic"`, `"gentle"`, `"instant"`) or custom adapter. */
  motion?: IslandMotionInput;
  /** Reading direction (`"ltr"`, `"rtl"`, or `"auto"`). */
  dir?: IslandDirection;
  /** Surface palette (`"dark"`, `"light"`, or `"system"`). */
  theme?: IslandTheme;
  /** Corner roundness in px when expanded or customized. */
  roundness?: number;
  /** Spring the capsule's width, height and corners when its content or panel changes. Default `true`. */
  autoMorph?: boolean;
  /** `"notifications"` renders nothing, leaving only toasts. Inherits from provider/store. */
  visibility?: IslandVisibility;
  /** Replaces the title + badge region, e.g. to wrap them in a link. Use `<IslandTitle>` inside. */
  children?: ReactNode;
}

/**
 * Headless dynamic island. Renders structure and `data-*` state only; import
 * `@upstand/island/island.css` for the default look (with solid + live Liquid
 * Glass + Dock mode + RTL + 120Hz spring physics), or style `[data-island…]` yourself.
 */
export const Island = forwardRef<HTMLDivElement, IslandProps>(function Island(
  { visibility: visibilityProp, ...props },
  forwarded,
) {
  const visibility = useIslandLayoutField("visibility", visibilityProp);
  return visibility === "notifications" ? null : <IslandCapsule ref={forwarded} {...props} />;
});

const IslandCapsule = forwardRef<HTMLDivElement, Omit<IslandProps, "visibility">>(function IslandCapsule(
  {
    leading,
    title,
    badge,
    trailing,
    progress = "auto",
    expanded,
    open = false,
    hideOnToast = true,
    busyFallbackLabel,
    position: positionProp,
    mode: modeProp,
    surface: surfaceProp,
    glass: glassProp,
    motion: motionProp,
    dir: dirProp,
    theme: themeProp,
    roundness: roundnessProp,
    autoMorph = true,
    children,
    style,
    ...rest
  },
  forwarded,
) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const expandedRef = useRef<HTMLDivElement>(null);
  const focusRef = useRef<HTMLElement | null>(null);
  useImperativeHandle(forwarded, () => ref.current as HTMLDivElement, []);

  const store = useIslandStore();
  const config = useIslandConfig();
  const toastActive = useIslandToastActive();
  const busy = useIsland((state) => state.busy);
  const busyLabel = useIsland((state) => state.busyLabel);

  const position = useIslandLayoutField("position", positionProp);
  const mode = useIslandLayoutField("mode", modeProp);
  const surface = useIslandLayoutField("surface", surfaceProp);
  const theme = useIslandLayoutField("theme", themeProp);
  const explicitTheme = themeProp !== undefined || config.theme !== undefined || store.hasLayoutOverride("theme");
  const resolvedDir = useIslandDirection(dirProp);
  const motionAdapter = useIslandMotion(motionProp);
  const isDark = useResolvedDarkTheme(explicitTheme ? theme : "inherit", ref);
  const glass = glassProp ?? config.glass;
  const roundness = roundnessProp ?? config.roundness;
  const edges = getPositionEdges(position);

  // Hidden until the leaving toast has morphed back into this shape.
  const toastOwns = useIsland((state) => state.toast !== null || state.leaving !== null);
  const hidden = hideOnToast && toastOwns;
  const showBusy = busy && !hidden;
  const isOpen = open && expanded !== undefined;
  const showProgress = progress === "auto" ? true : progress;
  const morphEnabled = autoMorph && !motionAdapter.reduced && motionAdapter.driver !== "css";
  const hasLeading = leading !== undefined && leading !== null && typeof leading !== "boolean";
  const hasTrailing = trailing !== undefined && trailing !== null && typeof trailing !== "boolean";
  const hasBadge = badge !== undefined && badge !== null && typeof badge !== "boolean";
  const [panelState, setPanelState] = useState({ open: isOpen, closing: false });
  if (panelState.open !== isOpen) setPanelState({ open: isOpen, closing: !isOpen });
  const closing = panelState.closing;
  // A panel that loses its content while closing keeps the last one until it is gone.
  const lastPanelRef = useRef<ReactNode>(expanded);
  if (expanded !== undefined) lastPanelRef.current = expanded;
  const panel = expanded ?? (closing ? lastPanelRef.current : undefined);
  const hasExpandedPanel = panel !== undefined;
  const onSettled = useCallback(() => {
    setPanelState((state) => (state.closing ? { ...state, closing: false } : state));
  }, []);

  useIslandMorph({ outerRef: ref, contentRef, panelRef: expandedRef, adapter: motionAdapter, enabled: morphEnabled, open: isOpen, paused: hidden, onSettled });
  useIslandFlip(anchorRef, ref, motionAdapter, position, mode);

  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el || !hideOnToast) return;
    return registerIsland(store, el);
  }, [store, hideOnToast]);

  useEffect(() => (isOpen ? store.expand() : undefined), [store, isOpen]);

  // Keep the last limit during collapse so tall panel contents cannot grow
  // past the available space while the grid track animates closed.
  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    const anchor = anchorRef.current;
    if (!el || !anchor || !isOpen || typeof window === "undefined") return;
    const viewport = window.visualViewport;
    let frame: number | null = null;
    const updateAvailable = () => {
      frame = null;
      const box = anchor.getBoundingClientRect();
      // Where the bar will rest, not where it is while it moves there.
      const moved = parseFloat(anchor.style.translate.split(" ")[1] ?? "0") || 0;
      const rect = { top: box.top - moved, bottom: box.bottom - moved, height: box.height };
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const available = edges.expandsDownward
        ? bottom - Math.max(top, rect.top) - 16
        : Math.min(bottom, rect.bottom) - top - 16;
      const barHeight = rect.height;
      el.style.setProperty("--island-available-height", `${Math.ceil(Math.max(barHeight, available))}px`);
    };
    const scheduleUpdate = () => { if (frame === null) frame = window.requestAnimationFrame(updateAvailable); };
    updateAvailable();
    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("scroll", scheduleUpdate, { capture: true, passive: true });
    viewport?.addEventListener("resize", scheduleUpdate);
    viewport?.addEventListener("scroll", scheduleUpdate);
    return () => {
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("scroll", scheduleUpdate, true);
      viewport?.removeEventListener("resize", scheduleUpdate);
      viewport?.removeEventListener("scroll", scheduleUpdate);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [isOpen, position, mode, edges.expandsDownward]);

  // `inert` keeps focus out of the island while the toast stands in for it,
  // and out of collapsed expanded content so keyboard Tab cannot enter it.
  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (hidden) {
      const active = document.activeElement;
      focusRef.current = active instanceof HTMLElement && el.contains(active) ? active : null;
    }
    el.inert = hidden;
    const back = focusRef.current;
    if (!hidden && back) {
      focusRef.current = null;
      // Only when nothing else took the focus meanwhile.
      if (back.isConnected && (document.activeElement === null || document.activeElement === document.body)) {
        back.focus({ preventScroll: true });
      }
    }
  }, [hidden]);

  useIsomorphicLayoutEffect(() => {
    const el = expandedRef.current;
    if (el) el.inert = !isOpen;
  }, [isOpen]);

  const mergedStyle: CSSProperties = {
    ...(motionAdapter.css?.vars as CSSProperties | undefined),
    ...(roundness !== undefined ? { "--island-radius-expanded": `${roundness}px`, "--island-roundness": `${roundness}px` } : null),
    ...style,
  };

  return (
    <div
      ref={anchorRef}
      data-island-anchor=""
      data-position={position}
      data-mode={mode}
      data-open={isOpen ? "" : undefined}
      data-hidden={hidden ? "" : undefined}
      data-dir={resolvedDir}
      dir={resolvedDir}
    >
      <div
        ref={ref}
        data-island=""
        data-position={position}
        data-mode={mode}
        data-surface={surface}
        data-motion={motionAdapter.name}
        data-auto-morph={morphEnabled ? "" : undefined}
        data-dir={resolvedDir}
        dir={resolvedDir}
        data-island-theme={explicitTheme ? theme : undefined}
        data-toast-active={toastActive ? "" : undefined}
        data-hidden={hidden ? "" : undefined}
        data-phase={hidden ? "toast" : isOpen ? "expanded" : mode === "dock" ? "docked" : showBusy ? "compact" : "resting"}
        data-busy={showBusy ? "" : undefined}
        data-open={isOpen ? "" : undefined}
        aria-hidden={hidden || undefined}
        aria-busy={showBusy || undefined}
        style={mergedStyle}
        {...rest}
      >
        {surface === "liquid-glass" && (
          <IslandGlassBackdrop
            variant="capsule"
            glass={glass}
            isDark={isDark}
            dockedEdge={mode === "dock" ? edges.vertical : null}
          />
        )}
        <div ref={contentRef} data-island-content="">
          <div data-island-bar="">
            {hasLeading && <div data-island-leading="">{leading}</div>}
            {children ?? (
              <div data-island-body="">
                <IslandTitle>{title}</IslandTitle>
                {hasBadge && <span data-island-badge="">{badge}</span>}
              </div>
            )}
            {hasTrailing && <div data-island-trailing="">{trailing}</div>}
          </div>
          {hasExpandedPanel && (
            <div
              ref={expandedRef}
              data-island-expanded=""
              data-open={isOpen ? "" : undefined}
              aria-hidden={!isOpen || undefined}
            >
              <div data-island-expanded-inner="">{panel}</div>
            </div>
          )}
        </div>
        <span role="status" data-island-sr="">{showBusy ? busyLabel ?? busyFallbackLabel ?? "" : ""}</span>
        {showProgress && <IslandProgress active={showBusy} />}
      </div>
    </div>
  );
});

export interface IslandTitleProps extends HTMLAttributes<HTMLSpanElement> {
  children?: ReactNode;
}

const TITLE_FADE_MS = 240;

/** What tells two titles apart: the text itself, or the key of an element. */
function titleKey(children: ReactNode): string | null {
  if (typeof children === "string" || typeof children === "number") return String(children);
  return isValidElement(children) && children.key !== null ? String(children.key) : null;
}

/** Title that crossfades to the newest busy label while the island is busy. */
export function IslandTitle({ children, ...rest }: IslandTitleProps) {
  const toastActive = useIslandToastActive();
  const busy = useIsland((state) => state.busy) && !toastActive;
  const label = useIsland((state) => state.busyLabel);
  const swapping = busy && Boolean(label);

  // Keep the previous title for the length of the crossfade.
  const key = titleKey(children);
  const [current, setCurrent] = useState({ key, seq: 0 });
  const [previous, setPrevious] = useState<{ seq: number; node: ReactNode } | null>(null);
  const shownRef = useRef<ReactNode>(children);
  if (key !== current.key) {
    setCurrent({ key, seq: current.seq + 1 });
    if (key !== null && current.key !== null) setPrevious({ seq: current.seq, node: shownRef.current });
  }
  useIsomorphicLayoutEffect(() => {
    shownRef.current = children;
  });
  useEffect(() => {
    if (!previous) return;
    const timer = setTimeout(() => setPrevious(null), TITLE_FADE_MS);
    return () => clearTimeout(timer);
  }, [previous]);

  return (
    <span data-island-title="" {...rest}>
      {previous && (
        <span key={previous.seq} aria-hidden="true" data-island-title-text="" data-previous="">{previous.node}</span>
      )}
      <span key={current.seq} data-island-title-text="" data-hidden={swapping ? "" : undefined}>{children}</span>
      {swapping && (
        <span key={label} aria-hidden="true" data-island-busy-label="">{label}</span>
      )}
    </span>
  );
}

/** Thin sweeping bar along the island's lower edge. */
export function IslandProgress({ active }: { active?: boolean }) {
  const busy = useIsland((state) => state.busy);
  const on = active ?? busy;
  return (
    <span aria-hidden="true" data-island-progress="" data-active={on ? "" : undefined}>
      {on && <span data-island-progress-bar="" />}
    </span>
  );
}

export interface IslandViewportProps extends Omit<HTMLAttributes<HTMLDivElement>, "dir"> {
  position?: IslandPosition;
  mode?: IslandMode;
  /** Vertical distance from the viewport edge (safe area). Defaults automatically per `position` & `mode`. */
  inset?: string;
  /** Horizontal distance from the viewport edge for `*-left` / `*-right` positions. */
  insetX?: string;
  dir?: IslandDirection;
  theme?: IslandTheme;
  children?: ReactNode;
}

/** Optional fixed container anchoring `<Island>` across all 6 viewport positions and Dock mode. */
export function IslandViewport({
  position: positionProp,
  mode: modeProp,
  inset,
  insetX,
  dir: dirProp,
  theme: themeProp,
  style,
  children,
  ...rest
}: IslandViewportProps) {
  const store = useIslandStore();
  const config = useIslandConfig();
  const position = useIslandLayoutField("position", positionProp);
  const mode = useIslandLayoutField("mode", modeProp);
  const theme = useIslandLayoutField("theme", themeProp);
  const explicitTheme = themeProp !== undefined || config.theme !== undefined || store.hasLayoutOverride("theme");
  const resolvedDir = useIslandDirection(dirProp);

  const mergedStyle = {
    ...(inset ? { "--island-inset": inset } : mode === "dock" ? { "--island-inset": "0px" } : null),
    ...(insetX ? { "--island-inset-x": insetX } : null),
    ...style,
  } as CSSProperties;

  return (
    <div
      data-island-viewport=""
      data-position={position}
      data-mode={mode}
      data-dir={resolvedDir}
      dir={resolvedDir}
      data-island-theme={explicitTheme ? theme : undefined}
      style={mergedStyle}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface IslandDockProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
}

/** Composable interactive dock row designed to sit inside `<Island>` (`children` or `expanded`). */
export const IslandDock = forwardRef<HTMLDivElement, IslandDockProps>(function IslandDock(
  { children, role = "toolbar", ...rest },
  forwarded,
) {
  return (
    <div ref={forwarded} role={role} data-island-dock="" {...rest}>
      {children}
    </div>
  );
});

export interface IslandDockItemProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: ReactNode;
  label?: string;
  /** Show text label beside icon (`false` by default for compact macOS-style dock icons). */
  showLabel?: boolean;
  /** Renders the active indicator dot beneath/beside the item. */
  active?: boolean;
  /** Optional notification dot (`true`) or compact badge content (`number` / `ReactNode`). */
  badge?: ReactNode | boolean;
}

/** Interactive button item inside `<IslandDock>` with optional badge and active dot. */
export const IslandDockItem = forwardRef<HTMLButtonElement, IslandDockItemProps>(function IslandDockItem(
  { icon, label, showLabel = false, active = false, badge, children, type = "button", className, ...rest },
  forwarded,
) {
  const ariaLabel = rest["aria-label"] ?? label;
  return (
    <button
      ref={forwarded}
      type={type}
      data-island-dock-item=""
      className={["island-dock-item", className].filter(Boolean).join(" ")}
      data-active={active ? "" : undefined}
      data-labeled={showLabel && label ? "" : undefined}
      aria-label={ariaLabel}
      aria-pressed={active || undefined}
      title={rest.title ?? (!showLabel ? label : undefined)}
      {...rest}
    >
      <span data-island-dock-icon="" aria-hidden="true">{icon}</span>
      {showLabel && label && <span data-island-dock-label="">{label}</span>}
      {children}
      {badge !== undefined && badge !== null && badge !== false && (
        <span data-island-dock-badge="" data-dot={badge === true ? "" : undefined} aria-hidden="true">
          {badge === true ? null : badge}
        </span>
      )}
      {active && <span data-island-dock-dot="" aria-hidden="true" />}
    </button>
  );
});

/** Vertical hairline separator inside `<IslandDock>`. */
export function IslandDockDivider(props: HTMLAttributes<HTMLSpanElement>) {
  return <span role="separator" aria-orientation="vertical" data-island-dock-divider="" {...props} />;
}
