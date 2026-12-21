/**
 * @module
 * The answer of a search that could not be answered now: a refusal, in the
 * locator's own slot of the read, beside the other locators' answers.
 *
 * b3nd-core's `read` answers one `Output` per locator and leaves what a
 * slot holds to the client's convention: "transport / programmer errors
 * throw … anything else … is encoded in the payload per the client's
 * convention" (`ProtocolRead`). This is the search convention.
 *
 * A search slot holds one of two things:
 *
 *   - its answer, always an array (a page of URIs or rows, ending in the
 *     cursor slot when paged);
 *   - a refusal, never an array: `{ refused: { code, message, waitingOn? } }`.
 *
 * `isSearchRefusal(payload)` tells them apart. It is meant for the slot of
 * a search locator (`isSearch(locator)`): a plain read's slot holds a
 * record, whose shape is the protocol's, and a record may look like
 * anything.
 *
 * What is a refusal and what still throws:
 *
 *   - A refusal is what a well-formed search meets at this node now, which
 *     may not hold for another locator of the same read, or for the same
 *     locator later: an engine that failed (`engine`), the node that holds
 *     the rows failed (`store`), the deadline passed (`deadline`), the index
 *     it names is not served (`unserved`) or is still filling (`filling`).
 *   - A throw is a locator this node could never answer as configured: the
 *     caller's grammar (no words, too many words, a malformed index key, an
 *     order the node does not declare, a search outside an index's scope,
 *     rows from a node with no store) and the operator's misconfiguration.
 *     b3nd-core calls those programmer errors, and they refuse the whole
 *     read, as `SearchError` (`code: "INVALID_URI"`, a 400) for the
 *     caller's part.
 *
 * One code is not a node's to give. `spent` is what a DOOR in front of a
 * node answers when the asker's search allowance is used up, in place of a
 * quiet partial answer (a read trimmed, an empty page). It is PROVISIONAL:
 * the convention's owner has still to confirm that it exists, and what it
 * is called. No engine here emits it (`EngineRefusalCode` leaves it out),
 * and it is never a wall: it says what the service will do for this asker
 * now, nothing about who may see what. See `PROTOCOLS.md`.
 *
 * This module imports nothing: no store, nothing of Deno or Node, so a
 * client that reads a search slot and a door that answers `spent` hold it
 * without the code that answers a search. It is also
 * `@bandeira-tech/b3nd-save/search/refusal`; `light.test.ts` holds it to
 * that. `./search` exports the same functions still.
 */

/** Why a search was refused. */
export type SearchRefusalCode =
  /** The read's deadline passed before this locator was answered. */
  | "deadline"
  /** The search engine failed: an error, a refused request, no answer. */
  | "engine"
  /** The node the rows (or, for postings and scans, the index) are read from failed. */
  | "store"
  /** The index the search names is not served here: never, or no longer. */
  | "unserved"
  /** The index the search names is filling, and is not answered part-filled. */
  | "filling"
  /**
   * PROVISIONAL, and a door's only: the asker's search allowance is used
   * up. `waitingOn` says when it resets. Never emitted by a search node,
   * and never to be used for authorization.
   */
  | "spent";

/**
 * The codes a search node may refuse with: every code but `spent`, which
 * only a door in front of a node answers.
 */
export type EngineRefusalCode = Exclude<SearchRefusalCode, "spent">;

/** The codes a refusal may carry, as `isSearchRefusal` accepts them. */
export const SEARCH_REFUSAL_CODES: readonly SearchRefusalCode[] = [
  "deadline",
  "engine",
  "store",
  "unserved",
  "filling",
  "spent",
];

/** The payload of a search slot that was refused. */
export interface SearchRefusal {
  refused: {
    code: SearchRefusalCode;
    /** For people: what happened, and what this node serves, if it bears. */
    message: string;
    /**
     * For `deadline`, `engine` and `store`: what the read was waiting on
     * when it failed (`Neo4j`, `Elasticsearch (index notes)`, `the store`).
     * For `spent`: when the asker's allowance resets, as the door says it.
     */
    waitingOn?: string;
  };
}

/** A refusal payload. */
export function searchRefusal(
  code: SearchRefusalCode,
  message: string,
  waitingOn?: string,
): SearchRefusal {
  return waitingOn === undefined
    ? { refused: { code, message } }
    : { refused: { code, message, waitingOn } };
}

/**
 * True when a search slot's payload is a refusal rather than an answer. A
 * search's answer is always an array, so the two cannot be mistaken; ask
 * this only of the slot of a search locator.
 */
export function isSearchRefusal(payload: unknown): payload is SearchRefusal {
  if (payload === null || typeof payload !== "object") return false;
  if (Array.isArray(payload)) return false;
  const refused = (payload as { refused?: unknown }).refused;
  if (refused === null || typeof refused !== "object") return false;
  const { code, message, waitingOn } = refused as Record<string, unknown>;
  return SEARCH_REFUSAL_CODES.includes(code as SearchRefusalCode) &&
    typeof message === "string" &&
    (waitingOn === undefined || typeof waitingOn === "string");
}

/** The message of a thrown value. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : JSON.stringify(error);
}
