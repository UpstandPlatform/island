import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
} from "react";

import { buildLensMap, resolveGlassQuality } from "../core/glass";
import type { IslandGlassOptions, IslandVerticalEdge } from "../core/types";

export interface IslandGlassBackdropProps {
  variant: "capsule" | "gooey";
  glass?: IslandGlassOptions;
  isDark: boolean;
  dockedEdge?: IslandVerticalEdge | null;
  initialPath?: string;
  width?: number;
  height?: number;
}

export interface IslandGlassBackdropHandle {
  updateGooey: (path: string, width: number, height: number) => void;
  setReveal: (opacity: number) => void;
}

type Quality = "lens" | "blur" | "solid";

const detected = new Map<string, Quality>();

/** Device facts do not change while the page is open, so each wish is resolved once. */
function detectQuality(wanted: "auto" | Quality): Quality {
  const known = detected.get(wanted);
  if (known) return known;
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean };
    userAgentData?: { brands?: { brand: string }[] };
  };
  const quality = resolveGlassQuality(wanted, {
    chromium: nav.userAgentData?.brands?.some(({ brand }) => brand === "Chromium") ?? /Chrom(e|ium)\//.test(nav.userAgent),
    webview: /; wv\)|Telegram/i.test(nav.userAgent),
    memory: nav.deviceMemory,
    cores: nav.hardwareConcurrency,
    saveData: nav.connection?.saveData,
  });
  detected.set(wanted, quality);
  return quality;
}

const subscribeNever = () => () => {};

function useGlassQuality(glass?: IslandGlassOptions): Quality {
  const wanted = glass?.quality ?? "auto";
  const quality = useSyncExternalStore(subscribeNever, () => detectQuality(wanted), () => "blur" as const);
  return quality === "lens" && (glass?.lite || glass?.refraction === 0) ? "blur" : quality;
}

/** Newest map, so a new surface (an island becoming a toast) bends light from its first frame. */
let newestMap = "";

/** The map is drawn at half size: it is smooth, and this is four times cheaper. */
const MAP_SCALE = 0.5;
const REDRAW_MS = 90;

function drawMap(trace: (context: CanvasRenderingContext2D) => void, width: number, height: number, depth: number): string | null {
  const w = Math.max(1, Math.round(width * MAP_SCALE));
  const h = Math.max(1, Math.round(height * MAP_SCALE));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.scale(w / width, h / height);
  context.fillStyle = "#fff";
  context.beginPath();
  trace(context);
  const pixels = context.getImageData(0, 0, w, h).data;
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = pixels[i * 4 + 3] ?? 0;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.putImageData(new ImageData(buildLensMap(alpha, w, h, depth * MAP_SCALE), w, h), 0, 0);
  return canvas.toDataURL();
}

/**
 * Liquid Glass surface shared by `<Island>` (`capsule`) and `<IslandToaster>`
 * (`gooey`). It bends the backdrop at the rim in Chromium, frosts it elsewhere,
 * and turns solid for reduced transparency, more contrast and forced colours.
 */
export const IslandGlassBackdrop = forwardRef<IslandGlassBackdropHandle, IslandGlassBackdropProps>(
  function IslandGlassBackdrop(
    { variant, glass, isDark, initialPath = "", width = 180, height = 40 },
    ref,
  ) {
    const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const clipId = `island-lg-clip-${rawId}`;
    const outsideId = `island-lg-out-${rawId}`;
    const gradId = `island-lg-rim-${rawId}`;
    const bevelId = `island-lg-bevel-${rawId}`;
    const prismId = `island-lg-prism-${rawId}`;
    const lensId = `island-lg-lens-${rawId}`;

    const rootRef = useRef<HTMLDivElement>(null);
    const layerRef = useRef<HTMLDivElement>(null);
    const rimSvgRef = useRef<SVGSVGElement>(null);
    const pathRefs = useRef(new Set<SVGPathElement>());
    const filterRef = useRef<SVGFilterElement>(null);
    const imageRef = useRef<SVGFEImageElement>(null);
    const gooeyRef = useRef({ key: "", path: initialPath, width, height });
    const redrawRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const drawIdRef = useRef(0);

    const quality = useGlassQuality(glass);
    const refraction = Math.max(0, Math.min(2.5, glass?.refraction ?? 1.15));
    const dispersion = Math.max(0, Math.min(2, glass?.dispersion ?? 0.75));
    const specular = Math.max(0, Math.min(2, glass?.specular ?? 1));
    const lite = Boolean(glass?.lite);
    const lens = quality === "lens";
    /** How wide the bent rim is, and how far it shifts the backdrop, in px. */
    const depth = 12 + refraction * 5;
    const bend = refraction * 26;

    const trackPath = useCallback((element: SVGPathElement | null) => {
      if (element) pathRefs.current.add(element);
    }, []);

    /** Cheap, every frame: stretch the current map over the new size. */
    const resizeLens = useCallback((w: number, h: number) => {
      for (const element of [filterRef.current, imageRef.current]) {
        element?.setAttribute("width", w.toFixed(1));
        element?.setAttribute("height", h.toFixed(1));
      }
    }, []);

    /** Once the shape rests: draw its exact map and swap it in when it is decoded. */
    const redrawLens = useCallback(() => {
      redrawRef.current = null;
      const root = rootRef.current;
      const image = imageRef.current;
      if (!root || !image) return;
      const shape = gooeyRef.current;
      const w = variant === "gooey" ? shape.width : root.offsetWidth;
      const h = variant === "gooey" ? shape.height : root.offsetHeight;
      if (w < 2 || h < 2) return;
      const href = drawMap((context) => {
        if (variant === "gooey") {
          context.fill(new Path2D(shape.path));
          return;
        }
        const cs = getComputedStyle(root);
        const radii = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius];
        context.roundRect(0, 0, w, h, radii.map((value) => Math.min(parseFloat(value) || 0, w / 2, h / 2)));
        context.fill();
      }, w, h, depth);
      if (!href) return;
      const drawId = ++drawIdRef.current;
      const ready = () => {
        if (drawId !== drawIdRef.current || !imageRef.current) return;
        newestMap = href;
        imageRef.current.setAttribute("href", href);
        layerRef.current?.style.setProperty("--island-glass-lens", `url(#${lensId})`);
      };
      const probe = new Image();
      probe.src = href;
      probe.decode().then(ready, ready);
    }, [depth, lensId, variant]);

    const scheduleRedraw = useCallback(() => {
      // Throttled, so a long morph is corrected on the way; the last call always draws.
      redrawRef.current ??= setTimeout(redrawLens, REDRAW_MS);
    }, [redrawLens]);

    useEffect(() => {
      const root = rootRef.current;
      const layer = layerRef.current;
      if (!lens || !root || !layer) return;
      const shape = gooeyRef.current;
      resizeLens(variant === "gooey" ? shape.width : root.offsetWidth, variant === "gooey" ? shape.height : root.offsetHeight);
      if (newestMap) layer.style.setProperty("--island-glass-lens", `url(#${lensId})`);
      redrawLens();
      const observer = variant === "capsule" && typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            resizeLens(root.offsetWidth, root.offsetHeight);
            scheduleRedraw();
          })
        : null;
      observer?.observe(root);
      return () => {
        observer?.disconnect();
        if (redrawRef.current !== null) clearTimeout(redrawRef.current);
        redrawRef.current = null;
        drawIdRef.current += 1;
        layer.style.removeProperty("--island-glass-lens");
      };
    }, [lens, lensId, variant, redrawLens, resizeLens, scheduleRedraw]);

    useImperativeHandle(
      ref,
      () => ({
        updateGooey(path: string, w: number, h: number) {
          const safeW = Math.max(1, w);
          const safeH = Math.max(1, h);
          const key = `${path}|${safeW.toFixed(2)}|${safeH.toFixed(2)}`;
          if (gooeyRef.current.key === key) return;
          gooeyRef.current = { key, path, width: safeW, height: safeH };
          rimSvgRef.current?.setAttribute("viewBox", `0 0 ${safeW.toFixed(2)} ${safeH.toFixed(2)}`);
          for (const element of pathRefs.current) {
            if (element.isConnected) element.setAttribute("d", path);
            else pathRefs.current.delete(element);
          }
          if (lens) {
            resizeLens(safeW, safeH);
            scheduleRedraw();
          }
        },
        setReveal(opacity: number) {
          // On the layers, not the root: a faded parent would hide the page from the glass.
          const value = String(Math.min(1, Math.max(0, opacity)));
          if (layerRef.current) layerRef.current.style.opacity = value;
          if (rimSvgRef.current) rimSvgRef.current.style.opacity = value;
        },
      }),
      [lens, resizeLens, scheduleRedraw],
    );

    const vars = {
      ...(glass?.blur !== undefined ? { "--island-glass-blur": `${Math.max(0, glass.blur)}px`, "--island-glass-lens-blur": `${Math.max(0, glass.blur)}px` } : null),
      ...(glass?.saturation !== undefined ? { "--island-glass-saturation": String(Math.max(0.5, glass.saturation)) } : null),
      ...(glass?.tint !== undefined ? { "--island-glass-tint": glass.tint } : null),
      "--island-glass-specular": String(specular),
    } as CSSProperties;

    const white = (strength: number) => `rgba(255, 255, 255, ${Math.min(1, strength * specular).toFixed(3)})`;
    const bevelWidth = Math.max(2, refraction * 4.5);
    const prismWidth = Math.max(1.5, refraction * 2.8);
    const prismOpacity = Math.min(0.45, dispersion * 0.28);
    const showOpticalBevel = !lite && specular > 0 && refraction > 0;
    const showPrism = !lite && dispersion > 0.05;
    // Freeze initial JSX SVG props so React re-renders never overwrite the live
    // clip path and rim geometry written by `updateGooey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const mountSvg = useMemo(
      () => ({
        path: initialPath,
        map: newestMap || undefined,
        width,
        height,
        viewBox: `0 0 ${Math.max(1, width)} ${Math.max(1, height)}`,
      }),
      [],
    );

    return (
      <div
        ref={rootRef}
        data-island-glass-backdrop=""
        data-variant={variant}
        data-quality={quality}
        data-lite={lite ? "" : undefined}
        aria-hidden="true"
        style={vars}
      >
        {lens && (
          <svg data-island-glass-lens="" width="0" height="0" aria-hidden="true">
            <filter ref={filterRef} id={lensId} filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" x="0" y="0" width={mountSvg.width} height={mountSvg.height} colorInterpolationFilters="sRGB">
              <feImage ref={imageRef} href={mountSvg.map} x="0" y="0" width={mountSvg.width} height={mountSvg.height} preserveAspectRatio="none" result="map" />
              <feDisplacementMap in="SourceGraphic" in2="map" scale={bend} xChannelSelector="R" yChannelSelector="G" />
            </filter>
          </svg>
        )}
        <div
          ref={layerRef}
          data-island-glass-layer=""
          style={variant === "gooey" ? { clipPath: `url(#${clipId})`, WebkitClipPath: `url(#${clipId})` } : undefined}
        >
          <div data-island-glass-tint="" />
          <div
            data-island-glass-sheen=""
            data-variant={variant}
            style={{ opacity: specular > 0 ? Math.min(1, 0.65 + specular * 0.35) : 0 }}
          />
          {variant === "capsule" && showPrism && (
            <div data-island-glass-prism="" style={{ opacity: prismOpacity }} />
          )}
        </div>

        {variant === "gooey" && (
          <svg
            ref={rimSvgRef}
            data-island-glass-rim=""
            viewBox={mountSvg.viewBox}
            aria-hidden="true"
          >
            <defs>
              <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
                <path ref={trackPath} d={mountSvg.path} />
              </clipPath>
              <mask id={outsideId} maskUnits="userSpaceOnUse" x="-80" y="-80" width="3000" height="3000">
                <rect x="-80" y="-80" width="3000" height="3000" fill="#fff" />
                <path ref={trackPath} d={mountSvg.path} fill="#000" />
              </mask>
              <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor={white(isDark ? 0.44 : 0.92)} />
                <stop offset="46%" stopColor={white(isDark ? 0.1 : 0.34)} />
                <stop offset="100%" stopColor={white(isDark ? 0.24 : 0.7)} />
              </linearGradient>
              <linearGradient id={bevelId} x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor={white(isDark ? 0.24 : 0.56)} />
                <stop offset="50%" stopColor="rgba(255, 255, 255, 0.02)" />
                <stop offset="100%" stopColor={white(isDark ? 0.1 : 0.28)} />
              </linearGradient>
              <linearGradient id={prismId} x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#38bdf8" />
                <stop offset="50%" stopColor="#ffffff" />
                <stop offset="100%" stopColor="#f472b6" />
              </linearGradient>
            </defs>
            {/* The shadow falls outside the shape only, so the glass never blurs its own shadow. */}
            <g mask={`url(#${outsideId})`}>
              <path ref={trackPath} data-island-glass-shadow="" d={mountSvg.path} />
            </g>
            {showOpticalBevel && (
              <g clipPath={`url(#${clipId})`}>
                <path ref={trackPath} d={mountSvg.path} fill="none" stroke={`url(#${bevelId})`} strokeWidth={bevelWidth} />
                {showPrism && (
                  <path
                    ref={trackPath}
                    d={mountSvg.path}
                    fill="none"
                    stroke={`url(#${prismId})`}
                    strokeOpacity={prismOpacity}
                    strokeWidth={prismWidth}
                  />
                )}
              </g>
            )}
            {specular > 0 && (
              <path ref={trackPath} data-island-glass-edge="" d={mountSvg.path} fill="none" stroke={`url(#${gradId})`} strokeWidth="1.25" />
            )}
          </svg>
        )}
      </div>
    );
  },
);
