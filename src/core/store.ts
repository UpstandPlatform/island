import { resolveIslandPhase } from "./phase";
import type {
  IslandDirection,
  IslandDismissReason,
  IslandEvents,
  IslandHaptic,
  IslandLayoutState,
  IslandMode,
  IslandPosition,
  IslandPromiseMessages,
  IslandState,
  IslandStoreOptions,
  IslandSurface,
  IslandTheme,
  IslandTimers,
  IslandToast,
  IslandToastMessage,
  IslandToastOptions,
  IslandToastType,
  IslandVisibility,
} from "./types";

export const DEFAULT_DURATIONS: Readonly<Record<IslandToastType, number | null>> = {
  success: 6000,
  error: 6000,
  warning: 6000,
  info: 6000,
  action: 6000,
  custom: 6000,
  loading: null,
};

export const DEFAULT_LAYOUT: Readonly<IslandLayoutState> = Object.freeze({
  position: "top-center",
  mode: "floating",
  surface: "solid",
  dir: "auto",
  theme: "dark",
  visibility: "always",
});

/** Snapshot used on the server and before anything happens. Never mutated. */
export const EMPTY_ISLAND_STATE: IslandState = Object.freeze({
  busy: false,
  busyCount: 0,
  busyLabel: null,
  toast: null,
  leaving: null,
  expanded: false,
  phase: "resting",
  queue: Object.freeze([]) as readonly IslandToast[],
  slots: Object.freeze({}),
  ...DEFAULT_LAYOUT,
});

const HAPTIC_FOR: Partial<Record<IslandToastType, IslandHaptic>> = {
  success: "success",
  error: "error",
  warning: "warning",
};

const LAYOUT_KEYS = ["position", "mode", "surface", "dir", "theme", "visibility"] as const;

export type IslandToastInput = IslandToastOptions & { type?: IslandToastType };

export interface IslandStore {
  getSnapshot: () => IslandState;
  /** Always the empty activity/toast state: busy and toasts are client-only. */
  getServerSnapshot: () => IslandState;
  subscribe: (listener: () => void) => () => void;
  on: <E extends keyof IslandEvents>(event: E, handler: IslandEvents[E]) => () => void;
  configure: (options: IslandStoreOptions) => void;

  /** Update layout configuration imperatively from anywhere. */
  setPosition: (position: IslandPosition) => void;
  setMode: (mode: IslandMode) => void;
  setSurface: (surface: IslandSurface) => void;
  setDir: (dir: IslandDirection) => void;
  setTheme: (theme: IslandTheme) => void;
  setVisibility: (visibility: IslandVisibility) => void;
  /** Whether a layout key has been explicitly configured on this store. */
  hasLayoutOverride: (key: keyof IslandLayoutState) => boolean;

  /** Mark the island busy; returns an idempotent `done` function. */
  busy: (label?: string | null) => () => void;

  show: (input: IslandToastInput) => string;
  update: (id: string, patch: IslandToastInput) => boolean;
  dismiss: (id?: string, reason?: IslandDismissReason) => void;
  promise: <T>(promise: Promise<T> | (() => Promise<T>), messages: IslandPromiseMessages<T>) => Promise<T>;
  /**
   * Pause / resume auto-dismiss of the visible toast (hover, focus, touch).
   * Each `reason` holds on its own; the timer runs again once all are released.
   */
  pause: (reason?: unknown) => void;
  resume: (reason?: unknown) => void;
  /**
   * For engines that animate a toast out. While one is registered, a dismissed
   * toast stays in `state.leaving` until the engine calls `exited` (or a safety
   * timeout passes). Returns `unregister`.
   */
  registerPresenter: () => () => void;
  /** The engine finished animating this toast out. */
  exited: (id: string) => void;
  /** Report an open expanded panel; returns an idempotent `release`. */
  expand: () => () => void;
  /** Forward a feedback hint to `onHaptic`. */
  haptic: (kind: IslandHaptic) => void;

  /** Register a slot value; the newest registration per key wins. Returns `release`. */
  setSlot: (key: string, value: unknown) => { update: (value: unknown) => void; release: () => void };
}

const defaultTimers: IslandTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Longest delay `setTimeout` can hold; anything above fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** A covered toast comes back for at least this long. */
const MIN_RETURN_MS = 1500;
/** A presenter that never reports back must not keep the island hidden. */
const EXIT_TIMEOUT_MS = 1500;

/** Surface an app error without letting it break the store. */
function report(error: unknown) {
  setTimeout(() => {
    throw error;
  }, 0);
}

let uid = 0;
const nextId = (prefix: string) => `${prefix}-${(++uid).toString(36)}`;

function toOptions(message: IslandToastMessage): IslandToastOptions {
  return typeof message === "string" ? { title: message } : message;
}

function assignLayoutField<K extends keyof IslandLayoutState>(
  target: IslandLayoutState,
  key: K,
  value: IslandLayoutState[K],
) {
  target[key] = value;
}

/** Create an isolated island store. Safe to call at import time: it touches no globals. */
export function createIslandStore(initial: IslandStoreOptions = {}): IslandStore {
  let options: IslandStoreOptions = { ...initial };
  const explicitLayout = new Set<keyof IslandLayoutState>();
  const initialLayout: IslandLayoutState = { ...DEFAULT_LAYOUT };
  let matchesDefaultLayout = true;

  for (const key of LAYOUT_KEYS) {
    const val = initial[key];
    if (val !== undefined) {
      explicitLayout.add(key);
      assignLayoutField(initialLayout, key, val);
      if (!Object.is(val, DEFAULT_LAYOUT[key])) {
        matchesDefaultLayout = false;
      }
    }
  }

  let layout: IslandLayoutState = initialLayout;
  const serverSnapshot: IslandState = matchesDefaultLayout
    ? EMPTY_ISLAND_STATE
    : Object.freeze({
        ...EMPTY_ISLAND_STATE,
        ...initialLayout,
        phase: resolveIslandPhase({ ...EMPTY_ISLAND_STATE, ...initialLayout }),
      });
  let state: IslandState = serverSnapshot;

  const listeners = new Set<() => void>();
  const handlers: { [E in keyof IslandEvents]?: Set<IslandEvents[E]> } = {};

  const busyEntries = new Map<number, string | null>();
  let busyToken = 0;

  const slotEntries = new Map<string, Map<number, unknown>>();
  let slotToken = 0;

  let visible: IslandToast | null = null;
  let queue: IslandToast[] = [];
  /** Ids the user or caller dismissed: late promise results stay quiet for them. */
  const dismissed = new Set<string>();

  let timer: unknown = null;
  let timerStartedAt = 0;
  let remaining: number | null = null;
  const pauses = new Set<string>();

  /** Time left for toasts a stacked toast covered. */
  const remainingById = new Map<string, number | null>();
  const expansions = new Set<number>();
  let expandToken = 0;
  let presenters = 0;
  let leaving: IslandToast | null = null;
  let exitTimer: unknown = null;

  const now = () => (options.now ?? Date.now)();
  const timers = () => options.timers ?? defaultTimers;

  function fire<E extends keyof IslandEvents>(event: E, ...args: Parameters<IslandEvents[E]>) {
    const set = handlers[event];
    if (!set) return;
    for (const handler of [...set]) {
      try {
        (handler as (...a: Parameters<IslandEvents[E]>) => void)(...args);
      } catch (error) {
        report(error);
      }
    }
  }

  function computeSlots(): Record<string, unknown> {
    const slots: Record<string, unknown> = {};
    for (const [key, entries] of slotEntries) {
      let last: unknown;
      for (const value of entries.values()) last = value;
      if (entries.size > 0) slots[key] = last;
    }
    return slots;
  }

  function emit(parts: { slots?: boolean } = {}) {
    let label: string | null = null;
    for (const value of busyEntries.values()) if (value) label = value;
    const next = {
      busy: busyEntries.size > 0,
      busyCount: busyEntries.size,
      busyLabel: label,
      toast: visible,
      leaving,
      expanded: expansions.size > 0,
      queue: queue.slice(),
      slots: parts.slots ? computeSlots() : state.slots,
      ...layout,
    };
    const previousPhase = state.phase;
    state = { ...next, phase: resolveIslandPhase(next) };
    const current = state;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        report(error);
      }
    }
    if (current.phase !== previousPhase) fire("phase", current.phase, previousPhase);
    fire("change", current);
  }

  function setLayout(patch: Partial<IslandLayoutState>) {
    let changed = false;
    const next: IslandLayoutState = { ...layout };
    for (const key of LAYOUT_KEYS) {
      const val = patch[key];
      if (val !== undefined) {
        explicitLayout.add(key);
        if (!Object.is(next[key], val)) {
          assignLayoutField(next, key, val);
          changed = true;
        }
      }
    }
    if (!changed) return;
    layout = next;
    emit();
    fire("layout", { ...layout });
  }

  function haptic(kind: IslandHaptic) {
    try {
      options.onHaptic?.(kind);
    } catch {
      // Feedback is best effort; never break a toast over it.
    }
  }

  function clearTimer() {
    if (timer !== null) timers().clear(timer);
    timer = null;
  }

  function startTimer(ms: number | null) {
    clearTimer();
    remaining = ms;
    if (ms === null || ms <= 0 || !(ms <= MAX_TIMEOUT_MS) || pauses.size > 0) return;
    timerStartedAt = now();
    const id = visible?.id;
    timer = timers().set(() => {
      timer = null;
      if (visible && visible.id === id) dismiss(id, "timeout");
    }, ms);
  }

  function durationFor(type: IslandToastType, explicit: number | null | undefined): number | null {
    if (explicit !== undefined && !Number.isNaN(explicit)) return explicit;
    const configured = options.durations?.[type];
    return configured !== undefined ? configured : DEFAULT_DURATIONS[type];
  }

  function clearLeaving() {
    if (exitTimer !== null) timers().clear(exitTimer);
    exitTimer = null;
    leaving = null;
  }

  /** The last toast is gone: keep it as `leaving` while an engine animates it out. */
  function startLeaving(toast: IslandToast) {
    clearLeaving();
    if (presenters === 0) return;
    leaving = toast;
    exitTimer = timers().set(() => {
      exitTimer = null;
      exited(toast.id);
    }, EXIT_TIMEOUT_MS);
  }

  function exited(id: string) {
    if (leaving?.id !== id) return;
    clearLeaving();
    emit();
  }

  function present(toast: IslandToast) {
    clearLeaving();
    visible = toast;
    const left = remainingById.get(toast.id);
    remainingById.delete(toast.id);
    startTimer(left !== undefined ? left : toast.duration);
    const kind = HAPTIC_FOR[toast.type];
    if (kind) haptic(kind);
    fire("show", toast);
  }

  function leave(toast: IslandToast, reason: IslandDismissReason) {
    if (reason === "user" || reason === "swipe" || reason === "api") {
      dismissed.add(toast.id);
      if (dismissed.size > 100) dismissed.delete(dismissed.values().next().value as string);
    }
    remainingById.delete(toast.id);
    try {
      toast.onDismiss?.(toast, reason);
    } catch (error) {
      // A broken callback must not wedge the queue.
      report(error);
    }
    fire("dismiss", toast, reason);
  }

  function show(input: IslandToastInput): string {
    const { type = "info", duration, ...rest } = input;
    const id = rest.id ?? nextId("island-toast");
    if (findToast(id)) {
      update(id, input);
      return id;
    }
    dismissed.delete(id);
    const toast: IslandToast = {
      ...rest,
      id,
      type,
      duration: durationFor(type, duration),
      createdAt: now(),
      version: 0,
    };
    const strategy = options.strategy ?? "replace";
    if (!visible) {
      present(toast);
    } else if (priorityOf(toast) > priorityOf(visible) || (strategy !== "queue" && priorityOf(toast) === priorityOf(visible))) {
      const previous = visible;
      if (strategy === "replace") {
        present(toast);
        leave(previous, "replaced");
      } else {
        const left = timeLeft();
        // Back for a moment too short to read is worse than not at all.
        remainingById.set(previous.id, left === null ? null : Math.max(left, Math.min(previous.duration ?? 0, MIN_RETURN_MS)));
        present(toast);
        enqueue(previous, true);
      }
    } else {
      enqueue(toast);
    }
    emit();
    return id;
  }

  function priorityOf(toast: IslandToast) {
    return toast.priority ?? 0;
  }

  /** Insert by priority; `first` puts it ahead of waiting toasts with the same priority. */
  function enqueue(toast: IslandToast, first = false) {
    const p = priorityOf(toast);
    const index = queue.findIndex((item) => (first ? priorityOf(item) <= p : priorityOf(item) < p));
    if (index === -1) queue.push(toast);
    else queue.splice(index, 0, toast);
    const max = Math.max(0, options.maxQueue ?? 3);
    while (queue.length > max) {
      const lowest = Math.min(...queue.map(priorityOf));
      const drop = queue
        .filter((item) => priorityOf(item) === lowest)
        .reduce((oldest, item) => (item.createdAt < oldest.createdAt ? item : oldest));
      queue = queue.filter((item) => item !== drop);
      leave(drop, "overflow");
    }
  }

  function timeLeft(): number | null {
    if (timer === null || remaining === null) return remaining;
    return Math.max(1, remaining - (now() - timerStartedAt));
  }

  function findToast(id: string) {
    if (visible?.id === id) return visible;
    return queue.find((toast) => toast.id === id);
  }

  function update(id: string, patch: IslandToastInput): boolean {
    const current = findToast(id);
    if (!current) return false;
    const { duration, id: _ignored, ...rest } = patch;
    const type = rest.type ?? current.type;
    const typeChanged = type !== current.type;
    const next: IslandToast = {
      ...current,
      ...rest,
      id,
      type,
      // A type change (loading -> success) picks up that type's default duration.
      duration: duration !== undefined ? durationFor(type, duration) : typeChanged ? durationFor(type, undefined) : current.duration,
      version: current.version + 1,
    };
    if (visible?.id === id) {
      visible = next;
      startTimer(next.duration);
      const kind = typeChanged ? HAPTIC_FOR[type] : undefined;
      if (kind) haptic(kind);
    } else {
      remainingById.delete(id);
      if (priorityOf(next) === priorityOf(current)) {
        queue = queue.map((toast) => (toast.id === id ? next : toast));
      } else {
        queue = queue.filter((toast) => toast.id !== id);
        enqueue(next);
      }
    }
    fire("update", next);
    emit();
    return true;
  }

  function dismiss(id?: string, reason: IslandDismissReason = "api") {
    if (id === undefined) {
      const all = [...(visible ? [visible] : []), ...queue];
      clearTimer();
      remaining = null;
      releasePauses();
      if (visible) startLeaving(visible);
      visible = null;
      queue = [];
      for (const toast of all) leave(toast, reason);
      if (all.length) emit();
      return;
    }
    if (visible?.id === id) {
      const previous = visible;
      clearTimer();
      remaining = null;
      visible = null;
      const next = queue.shift();
      if (!next || reason === "user" || reason === "swipe" || reason === "api") releasePauses();
      if (next) present(next);
      else startLeaving(previous);
      leave(previous, reason);
      emit();
      return;
    }
    const waiting = queue.find((toast) => toast.id === id);
    if (!waiting) return;
    queue = queue.filter((toast) => toast.id !== id);
    leave(waiting, reason);
    emit();
  }

  function promise<T>(input: Promise<T> | (() => Promise<T>), messages: IslandPromiseMessages<T>): Promise<T> {
    const id = show({ ...toOptions(messages.loading), id: messages.id ?? nextId("island-promise"), type: "loading", duration: null });
    let p: Promise<T>;
    try {
      p = typeof input === "function" ? input() : input;
    } catch (error) {
      p = Promise.reject(error);
    }
    const settle = (type: "success" | "error", message: IslandToastMessage | null | undefined) => {
      if (dismissed.has(id)) return;
      if (message === null || message === undefined) {
        dismiss(id, "api");
        return;
      }
      const opts = { ...toOptions(message), type };
      // Replaced while loading? Show the result on its own instead of losing it.
      if (!update(id, { description: undefined, action: undefined, icon: undefined, content: undefined, duration: undefined, ...opts })) {
        show({ ...opts, id });
      }
    };
    /** A throwing message function must not leave the spinner up forever. */
    const result = <A>(type: "success" | "error", message: IslandToastMessage | ((arg: A) => IslandToastMessage | null), arg: A) => {
      let resolvedMessage: IslandToastMessage | null = null;
      try {
        resolvedMessage = typeof message === "function" ? message(arg) : message;
      } catch (error) {
        report(error);
      }
      settle(type, resolvedMessage);
    };
    p.then(
      (value) => result("success", messages.success, value),
      (error: unknown) => result("error", messages.error, error),
    );
    return p;
  }

  /** A dismissed toast drops its holds; a hidden page keeps holding the next one. */
  function releasePauses() {
    for (const reason of [...pauses]) if (reason !== "page") pauses.delete(reason);
  }

  /** Anything but a string (an event from `onMouseEnter={store.pause}`) is the shared reason. */
  const holdName = (reason: unknown) => (typeof reason === "string" ? reason : "default");

  function pause(reason?: unknown) {
    const was = pauses.size > 0;
    pauses.add(holdName(reason));
    if (was) return;
    if (timer !== null && remaining !== null) {
      remaining = Math.max(0, remaining - (now() - timerStartedAt));
      clearTimer();
    }
  }

  function resume(reason?: unknown) {
    if (!pauses.delete(holdName(reason)) || pauses.size > 0) return;
    // A timer paused at its deadline has 0ms left, which `startTimer` would treat as sticky.
    const expired = remaining === 0 && visible?.duration !== null && visible?.duration !== 0;
    if (visible) startTimer(expired ? 1 : remaining);
  }

  function registerPresenter() {
    presenters += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      presenters -= 1;
      if (presenters === 0 && leaving) exited(leaving.id);
    };
  }

  function expand() {
    const token = ++expandToken;
    expansions.add(token);
    if (expansions.size === 1) emit();
    return () => {
      if (expansions.delete(token) && expansions.size === 0) emit();
    };
  }

  function busy(label: string | null = null) {
    const token = ++busyToken;
    busyEntries.set(token, label);
    emit();
    fire("busy", { busy: true, label: state.busyLabel, count: busyEntries.size });
    let done = false;
    return () => {
      if (done) return;
      done = true;
      busyEntries.delete(token);
      emit();
      fire("busy", { busy: busyEntries.size > 0, label: state.busyLabel, count: busyEntries.size });
    };
  }

  function setSlot(key: string, value: unknown) {
    const token = ++slotToken;
    let entries = slotEntries.get(key);
    if (!entries) slotEntries.set(key, (entries = new Map()));
    entries.set(token, value);
    emit({ slots: true });
    let released = false;
    return {
      update(next: unknown) {
        if (released || !entries) return;
        if (Object.is(entries.get(token), next)) return;
        entries.set(token, next);
        emit({ slots: true });
      },
      release() {
        if (released) return;
        released = true;
        entries?.delete(token);
        if (entries?.size === 0) slotEntries.delete(key);
        emit({ slots: true });
      },
    };
  }

  return {
    getSnapshot: () => state,
    getServerSnapshot: () => serverSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    on(event, handler) {
      const map = handlers as Record<string, Set<typeof handler> | undefined>;
      const set = (map[event] ??= new Set());
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
    configure(next) {
      options = { ...options, ...next };
      setLayout(next);
    },
    setPosition: (position) => setLayout({ position }),
    setMode: (mode) => setLayout({ mode }),
    setSurface: (surface) => setLayout({ surface }),
    setDir: (dir) => setLayout({ dir }),
    setTheme: (theme) => setLayout({ theme }),
    setVisibility: (visibility) => setLayout({ visibility }),
    hasLayoutOverride: (key) => explicitLayout.has(key),
    busy,
    show,
    update,
    dismiss,
    promise,
    pause,
    resume,
    registerPresenter,
    exited,
    expand,
    haptic,
    setSlot,
  };
}
