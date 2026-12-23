/** How an action of the agent may fail, when it matters whether it was done. */

/** Refused before anything was done, and trying again changes nothing. */
export class Refusal extends Error {}

/** The input was sent, and what it did is not known. */
export class UncertainError extends Error {}

/** A read reached the network, and the site gave no answer that can be used: another try may work. */
export class NetworkError extends Error {}

/** A read was redirected to what looks like a sign-in page of another site, which was not followed. */
export class SignInRedirect extends Error {}
