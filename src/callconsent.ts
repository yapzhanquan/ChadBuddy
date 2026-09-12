/**
 * Who has agreed to be recorded on a call.
 *
 * Same live-binding idiom as proposals.ts, copy.ts and emotions.ts: an
 * exported `let` the render reads, a setter live mode calls, and accessors on
 * top so the page never has to know the shape of the row. Empty in seed mode —
 * the seed has nobody to ring, so the call button never appears there and this
 * list never has to say anything.
 *
 * What this is NOT: the consent check.
 *
 * This is a mirror, kept for rendering. It exists so the advisor can see, at a
 * glance, whether pressing Call is going to start a recorder — and so the
 * prompt only interrupts once per client instead of once per call. Every value
 * in it arrived over a websocket, lives in a renderer this app injects scripts
 * into, and can be a few hundred milliseconds stale or simply wrong if the
 * subscription dropped.
 *
 * The authoritative check is server-side, in convex/http.ts, where the upload
 * lands: the httpAction re-reads the `callConsent` table before it stores a
 * single byte, and refuses audio for a client who never agreed. That is the
 * gate. A consent check in the page is a button, not a gate — anything that
 * can be bypassed by editing a variable in a devtools console was never
 * protecting the person on the other end of the line.
 *
 * The two layers are not redundant. This one keeps the advisor honest without
 * nagging them; the server one keeps the system honest whatever the page does.
 */

export interface Consent {
  /** The client this is about. Keys, not ids — the same key the thread uses. */
  clientKey: string;
  /**
   * Live right now: granted at some point and not revoked since.
   *
   * Computed on the server rather than here, because the table stores a
   * revocation as a tombstone (`revokedTs`) rather than a delete — a consent
   * that vanished cannot be told apart from one that never existed, and the
   * difference between those two is the whole audit.
   */
  granted: boolean;
  grantedTs: number;
  method: "spoken-on-call" | "written";
}

export let callConsents: Consent[] = [];

export function setCallConsents(next: Consent[]): void {
  callConsents = next.slice();
}

/** The row for one client, or null when nobody ever asked them. */
export function consentFor(key: string): Consent | null {
  return callConsents.find((c) => c.clientKey === key) ?? null;
}

/**
 * Granted and still standing.
 *
 * Read this before arming a recorder in the UI. Read it again on the server
 * before keeping the audio — see the header. The default on every unknown
 * answer is `false`: a client we have no row for has not agreed, and a
 * subscription that has not delivered yet is indistinguishable from that, so
 * both fall the same way. Silence is not consent, including the network's.
 */
export function hasConsent(key: string): boolean {
  return consentFor(key)?.granted === true;
}
