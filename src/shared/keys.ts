/** The keys the agent may press. */

export const KEYS = ["Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown"] as const;

export type Key = (typeof KEYS)[number];
