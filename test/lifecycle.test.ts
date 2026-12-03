import { describe, expect, test } from "bun:test";

import { buildGooeyPath, createIslandApi, createIslandStore, resolveGlassQuality, resolveIslandPhase, type IslandPhase, type IslandStoreOptions } from "../src/core";
import { buildLensMap } from "../src/core/glass";

function setup(options: IslandStoreOptions = {}) {
  let time = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const store = createIslandStore({
    now: () => time,
    timers: {
      set: (fn, ms) => {
        pending.set(++seq, { at: time + ms, fn });
        return seq;
      },
      clear: (id) => void pending.delete(id as number),
    },
    ...options,
  });
  const advance = (ms: number) => {
    time += ms;
    for (const [id, entry] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
      if (entry.at <= time && pending.delete(id)) entry.fn();
    }
  };
  return { store, api: createIslandApi(() => store), advance };
}

const shown = (store: ReturnType<typeof setup>["store"]) => store.getSnapshot().toast?.title ?? null;
const waiting = (store: ReturnType<typeof setup>["store"]) => store.getSnapshot().queue.map((toast) => toast.title);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("phase", () => {
  const base = { visibility: "always", mode: "floating", toast: null, leaving: null, expanded: false, busy: false } as const;
  test("exactly one phase, by precedence", () => {
    const toast = { id: "a", type: "info", duration: null, createdAt: 0, version: 0 } as const;
    expect(resolveIslandPhase(base)).toBe("resting");
    expect(resolveIslandPhase({ ...base, busy: true })).toBe("compact");
    expect(resolveIslandPhase({ ...base, busy: true, mode: "dock" })).toBe("docked");
    expect(resolveIslandPhase({ ...base, mode: "dock", expanded: true })).toBe("expanded");
    expect(resolveIslandPhase({ ...base, expanded: true, visibility: "notifications" })).toBe("hidden");
    expect(resolveIslandPhase({ ...base, visibility: "notifications", toast })).toBe("toast");
    expect(resolveIslandPhase({ ...base, expanded: true, leaving: toast })).toBe("toast");
  });

  test("the store reports every change once", () => {
    const { store, api } = setup();
    const seen: IslandPhase[] = [];
    store.on("phase", (phase) => seen.push(phase));
    const done = store.busy("Saving");
    const close = store.expand();
    api.toast.info("Hi");
    api.toast.dismiss();
    close();
    close();
    done();
    expect(seen).toEqual(["compact", "expanded", "toast", "expanded", "compact", "resting"]);
  });
});

describe("leaving", () => {
  test("a dismissed toast owns the island until its engine is done", () => {
    const { store, api } = setup();
    const unregister = store.registerPresenter();
    const id = api.toast.info("Hi");
    api.toast.dismiss(id);
    expect(store.getSnapshot()).toMatchObject({ toast: null, leaving: { id }, phase: "toast" });
    store.exited("other");
    expect(store.getSnapshot().phase).toBe("toast");
    store.exited(id);
    expect(store.getSnapshot()).toMatchObject({ leaving: null, phase: "resting" });
    unregister();
  });

  test("without an engine, or if the engine goes away or hangs, nothing stays hidden", () => {
    const { store, api, advance } = setup();
    api.toast.dismiss(api.toast.info("a"));
    expect(store.getSnapshot().phase).toBe("resting");
    const unregister = store.registerPresenter();
    api.toast.dismiss(api.toast.info("b"));
    advance(1500);
    expect(store.getSnapshot().phase).toBe("resting");
    api.toast.dismiss(api.toast.info("c"));
    unregister();
    expect(store.getSnapshot().phase).toBe("resting");
  });

  test("a new toast ends the leaving one", () => {
    const { store, api } = setup();
    store.registerPresenter();
    const id = api.toast.info("a");
    api.toast.dismiss(id);
    api.toast.info("b");
    expect(store.getSnapshot()).toMatchObject({ leaving: null, toast: { title: "b" } });
    store.exited(id);
    expect(shown(store)).toBe("b");
  });
});

describe("priority and stack", () => {
  test("a lower priority waits instead of replacing", () => {
    const { store, api } = setup();
    api.toast.error("Payment failed", { priority: 1 });
    api.toast.info("Synced");
    expect([shown(store), waiting(store)]).toEqual(["Payment failed", ["Synced"]]);
    api.toast.dismiss(store.getSnapshot().toast?.id);
    expect(shown(store)).toBe("Synced");
  });

  test("a higher priority goes ahead in the queue and interrupts it", () => {
    const { store, api } = setup({ strategy: "queue", maxQueue: 5 });
    api.toast.info("a");
    api.toast.info("b");
    api.toast.error("urgent", { priority: 2 });
    api.toast.info("c", { priority: 1 });
    expect([shown(store), waiting(store)]).toEqual(["urgent", ["c", "a", "b"]]);
  });

  test("overflow drops the lowest priority, oldest first", () => {
    const { store, api, advance } = setup({ strategy: "queue", maxQueue: 2 });
    const dropped: string[] = [];
    store.on("dismiss", (toast, reason) => reason === "overflow" && dropped.push(toast.title ?? ""));
    api.toast.info("shown", { priority: 3 });
    for (const [title, priority] of [["keep", 1], ["old", 0], ["new", 0]] as const) {
      advance(1);
      api.toast.info(title, { priority, duration: null });
    }
    expect([waiting(store), dropped]).toEqual([["keep", "new"], ["old"]]);
  });

  test("stack: a covered toast returns with the time it had left", () => {
    const { store, api, advance } = setup({ strategy: "stack" });
    api.toast.info("first", { duration: 5000 });
    advance(3000);
    api.toast.info("second", { duration: 4000 });
    expect([shown(store), waiting(store)]).toEqual(["second", ["first"]]);
    advance(4000);
    expect(shown(store)).toBe("first");
    advance(1999);
    expect(shown(store)).toBe("first");
    advance(1);
    expect(shown(store)).toBe(null);
  });

  test("stack: a toast covered at the last moment comes back long enough to read", () => {
    const { store, api, advance } = setup({ strategy: "stack" });
    api.toast.info("first", { duration: 5000 });
    advance(4990);
    api.toast.info("second", { duration: 1000 });
    advance(1000);
    advance(1499);
    expect(shown(store)).toBe("first");
    advance(1);
    expect(shown(store)).toBe(null);
  });

  test("raising the priority of a waiting toast moves it ahead", () => {
    const { store, api } = setup({ strategy: "queue" });
    api.toast.info("a");
    api.toast.info("b");
    const id = api.toast.info("c");
    api.toast.update(id, { priority: 1 });
    expect(waiting(store)).toEqual(["c", "b"]);
  });
});

describe("no stuck toasts", () => {
  test("a message function that throws closes the spinner", async () => {
    const { store, api } = setup();
    const errors: unknown[] = [];
    const original = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      try { fn(); } catch (error) { errors.push(error); }
      return 0;
    }) as unknown as typeof setTimeout;
    try {
      const work = api.toast.promise(Promise.resolve(1), { loading: "…", success: () => { throw new Error("bad copy"); }, error: "no" });
      await work;
      await Promise.resolve();
    } finally {
      globalThis.setTimeout = original;
    }
    expect(store.getSnapshot().toast).toBe(null);
    expect(errors).toHaveLength(1);
  });

  test("returning null ends a promise toast quietly", async () => {
    const { store, api } = setup();
    await api.toast.promise(Promise.resolve(1), { loading: "Saving", success: () => null, error: "no" });
    await flush();
    expect(store.getSnapshot().toast).toBe(null);
  });

  test("NaN uses the default time and a huge one never fires at once", () => {
    const { store, api, advance } = setup();
    api.toast.info("a", { duration: Number.NaN });
    expect(store.getSnapshot().toast?.duration).toBe(6000);
    advance(6000);
    expect(shown(store)).toBe(null);
    api.toast.info("b", { duration: 1e12 });
    advance(60_000);
    expect(shown(store)).toBe("b");
  });

  test("a throwing handler or listener does not stop the others", () => {
    const { store, api } = setup();
    const original = globalThis.setTimeout;
    let reported = 0;
    globalThis.setTimeout = (() => { reported += 1; return 0; }) as unknown as typeof setTimeout;
    try {
      let heard = 0;
      store.on("show", () => { throw new Error("x"); });
      store.subscribe(() => { throw new Error("y"); });
      store.subscribe(() => { heard += 1; });
      api.toast.info("a");
      expect([shown(store), heard, reported]).toEqual(["a", 1, 2]);
    } finally {
      globalThis.setTimeout = original;
    }
  });

  test("pause reasons hold on their own, and a hidden page outlives a dismissal", () => {
    const { store, api, advance } = setup({ strategy: "queue" });
    api.toast.info("a", { duration: 1000 });
    api.toast.info("b", { duration: 1000 });
    store.pause();
    store.pause("page");
    store.resume();
    advance(5000);
    expect(shown(store)).toBe("a");
    api.toast.dismiss(store.getSnapshot().toast?.id);
    advance(5000);
    expect(shown(store)).toBe("b");
    store.resume("page");
    advance(1000);
    expect(shown(store)).toBe(null);
  });

  test("pause and resume work as plain event handlers", () => {
    const { store, api, advance } = setup();
    api.toast.info("a", { duration: 1000 });
    store.pause({ type: "mouseenter" });
    store.resume({ type: "mouseleave" });
    advance(1000);
    expect(shown(store)).toBe(null);
  });
});

describe("glass", () => {
  const strong = { chromium: true, memory: 8, cores: 8 };
  test("quality follows the browser and the device", () => {
    expect(resolveGlassQuality("auto", strong)).toBe("lens");
    expect(resolveGlassQuality("auto", { chromium: false })).toBe("blur");
    expect(resolveGlassQuality("lens", { chromium: false })).toBe("blur");
    expect(resolveGlassQuality("auto", { ...strong, cores: 4 })).toBe("blur");
    expect(resolveGlassQuality("auto", { ...strong, webview: true })).toBe("blur");
    expect(resolveGlassQuality("auto", { ...strong, memory: 2 })).toBe("solid");
    expect(resolveGlassQuality("solid", strong)).toBe("solid");
  });

  test("the map bends the rim toward the middle and leaves the middle alone", () => {
    const width = 60;
    const height = 40;
    const map = buildLensMap(new Uint8ClampedArray(width * height).fill(255), width, height, 12);
    const at = (x: number, y: number) => [map[(y * width + x) * 4], map[(y * width + x) * 4 + 1]];
    expect(at(30, 20)).toEqual([128, 128]);
    expect(at(0, 20)[0]).toBeGreaterThan(150);
    expect(at(width - 1, 20)[0]).toBeLessThan(106);
    expect(at(30, 0)[1]).toBeGreaterThan(150);
  });

  test("flare 0 is the island's plain rounded box", () => {
    const box = { width: 320, pillHeight: 40, pillX: 80, pillWidth: 160, bodyHeight: 60, roundness: 16 };
    const xs = (path: string) => [...path.matchAll(/[ML] ([\d.]+)/g)].map((match) => Number(match[1]));
    expect(Math.min(...xs(buildGooeyPath({ ...box, flare: 0 })))).toBe(80);
    expect(Math.min(...xs(buildGooeyPath(box)))).toBeLessThan(20);
  });
});
