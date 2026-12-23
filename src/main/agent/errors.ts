/** How an action of the agent may fail, when it matters whether it was done. */

/** Refused before anything was done, and trying again changes nothing. */
export class Refusal extends Error {}

/** The input was sent, and what it did is not known. */
export class UncertainError extends Error {}
