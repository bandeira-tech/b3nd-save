/**
 * @module
 * Search as a locator: `<template or listing>?search=<words>`, answered by
 * a node placed in front of the node that keeps the records. See
 * `./README.md` for what a match is, who knows a record's text, and how a
 * door judges a search.
 *
 * Answers come in ascending URI order. A node may also declare ranked
 * orders (`x-order=relevance`, `x-order=recent`; see `./rank.ts`), which
 * answer the same rows in another order and refuse where not declared.
 *
 * Ways to answer, all held to `searchConformance`:
 *
 *   - `searchable`: scan what the locator names inside the node that
 *     holds it. Writes nothing; reads the region; sends only matches.
 *   - `ftsSearch`: an SQLite FTS5 index beside the store (D1, Durable
 *     Objects, any SQLite with FTS5), filled on `receive`, or in the
 *     store's own transaction by `indexed`, and by `backfillFts`.
 *   - `indexing` + `postingSearch`: an index kept as plain outputs under a
 *     root of its own, read by seeking over ordered keys. Any store that
 *     lists in order; a client can write it under blinded words.
 *   - `neo4jSearch`: a Neo4j graph of the URI tree and its words beside
 *     the store, filled on `receive` and by `backfillNeo4j`; a batch of
 *     searches is one statement per round.
 *   - `elasticsearchSearch`: an Elasticsearch index kept as a projection
 *     beside a store, filled on `receive` and by
 *     `backfillElasticsearchSearch`; rows are read from the store.
 *
 * `followStore` keeps any of the indexes in step by following the store's
 * changes instead of indexing on the write path; see `./follow.ts`.
 *
 * Index declarations (`./DECLARATIONS.md`): an app says as data what it
 * expects indexed (`IndexDeclaration`), `interpret` turns that into a
 * `TextOf` and a `TimeOf`, and `declaredSearch` serves several, each
 * asked for by name with `x-search.index=name@version`. It takes them at
 * mount and while it runs (`declare`, `fill`, `retire`).
 *
 * Two parts of this are exported on their own, each importing no store
 * and nothing of Deno or Node: `./search/text` (`text.ts`: the one
 * definition of a match, for a client that marks or matches locally) and
 * `./search/door` (`door.ts`: what a door reads off a locator).
 */

export {
  fold,
  jsonText,
  matches,
  matchesWords,
  matchRanges,
  MAX_TERMS,
  MAX_WORD,
  parseSearch,
  type Search,
  SEARCH_PARAM,
  SearchError,
  type TextOf,
  type TextRange,
  type TimeOf,
  words,
} from "./text.ts";
export {
  AFTER_PARAM,
  answerPage,
  compareUris,
  INDEX_PARAM,
  isSearch,
  literalScope,
  ORDER_PARAM,
  parseSearchLocator,
  SEARCH_ORDERS,
  type SearchLocator,
  type SearchOrder,
} from "./locator.ts";
export {
  compareRanked,
  rankedAfterCursor,
  type RankedRow,
  type RankKey,
  refuseOrder,
  relevance,
  RELEVANCE_WHOLE,
  RELEVANCE_WORDS,
  sortRanked,
  timeKey,
} from "./rank.ts";
export { searchable, type SearchableOptions } from "./scan.ts";
export type { SearchCost, SearchCostSink, SearchSlotCost } from "./cost.ts";
export {
  type EngineRefusalCode,
  isSearchRefusal,
  SEARCH_REFUSAL_CODES,
  type SearchRefusal,
  searchRefusal,
  type SearchRefusalCode,
} from "./refusal.ts";
export {
  canIndex,
  indexed,
  type IndexedMedium,
  type IndexedOptions,
} from "./indexed.ts";
export {
  backfillFts,
  type BackfillResult,
  type BackfillRun,
  BATCH_STATEMENT,
  EXPANSION,
  FTS_LAYOUT,
  type FtsIndexOptions,
  type FtsSchemaOptions,
  ftsSearch,
  type FtsSearchOptions,
  ftsSearchSchema,
  provisionFtsSearch,
} from "./fts5.ts";
export {
  backfillPostings,
  type BackfillPostingsResult,
  type BackfillPostingsRun,
  compileLayout,
  decodeLeaf,
  encodeLeaf,
  indexing,
  type IndexingOptions,
  indexRecord,
  type PostingLayout,
} from "./postings.ts";
export { postingSearch, type PostingSearchOptions } from "./posting-search.ts";
export {
  backfillReach,
  coversReach,
  type Reach,
  type ReachRun,
  scopeReach,
} from "./reach.ts";
export {
  backfillNeo4j,
  type BackfillNeo4jResult,
  type BackfillNeo4jRun,
  dropNeo4jSpace,
  foldersOf,
  NEO4J_SEARCH_SCHEMA,
  type Neo4jExecutor,
  type Neo4jRecordSource,
  neo4jSearch,
  type Neo4jSearchOptions,
  orderKey,
  provisionNeo4jSearch,
  warmNeo4jSearch,
} from "./neo4j.ts";
export {
  backfillElasticsearchSearch,
  type ElasticsearchBackfillResult,
  type ElasticsearchBackfillRun,
  type ElasticsearchBulkItem,
  type ElasticsearchBulkOp,
  type ElasticsearchRefresh,
  elasticsearchRelevanceQuery,
  elasticsearchSearch,
  type ElasticsearchSearchDoc,
  type ElasticsearchSearchExecutor,
  elasticsearchSearchIndexBody,
  type ElasticsearchSearchOptions,
  elasticsearchSearchQuery,
  type ElasticsearchSearchResponse,
  provisionElasticsearchSearch,
  searchDocId,
  searchScopes,
} from "./elasticsearch.ts";
export {
  alreadyKept,
  type FollowBackfillResult,
  type Follower,
  type FollowLag,
  type FollowOptions,
  type FollowRun,
  followStore,
} from "./follow.ts";
export {
  declarationHash,
  declarationKey,
  type Decoder,
  type IndexDeclaration,
  interpret,
  type Interpreted,
  parseDeclaration,
  parseIndexKey,
} from "./declaration.ts";
export {
  type DeclarationLedger,
  type DeclaredSearch,
  declaredSearch,
  type DeclaredSearchOptions,
  type FillRun,
  indexAsked,
  type IndexState,
  type IndexStatus,
  type Unnamed,
  withIndex,
} from "./declared.ts";
export {
  type ConformanceOptions,
  CORPUS_TEMPLATE,
  searchConformance,
  type SearchSubject,
} from "./conformance.ts";
