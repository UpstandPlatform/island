import type { IslandPhase, IslandState } from "./types";

/** Pure state machine: the one phase the island is in. */
export function resolveIslandPhase(
  state: Pick<IslandState, "visibility" | "mode" | "toast" | "leaving" | "expanded" | "busy">,
): IslandPhase {
  if (state.toast || state.leaving) return "toast";
  if (state.visibility === "notifications") return "hidden";
  if (state.expanded) return "expanded";
  if (state.mode === "dock") return "docked";
  return state.busy ? "compact" : "resting";
}
