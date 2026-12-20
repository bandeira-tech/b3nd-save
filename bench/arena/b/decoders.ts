/**
 * The decoders this node's operator registers, by the name a declaration
 * gives. A decoder is the app's codec, run in the node.
 */
import type { Decoder } from "../../../src/search/mod.ts";
import { decodeEvent } from "../apps/events/model.ts";

export const DECODERS: Record<string, Decoder> = {
  "arena/event@1": (payload) => decodeEvent(payload as Uint8Array),
};
