/**
 * @module
 * Search as a locator: `<template or listing>?search=<words>`, answered by
 * a node placed in front of the node that keeps the records. See
 * `./README.md` for what a match is, who knows a record's text, and how a
 * door judges a search.
 *
 * Ways to answer, all held to `searchConformance`:
 *
 *   - `searchable`: scan what the locator names inside the node that
 *     holds it. Writes nothing; reads the region; sends only matches.
 *   - `ftsSearch`: an SQLite FTS5 index beside the store (D1, Durable
 *     Objects, any SQLite with FTS5), filled on `receive` and by
 *     `backfillFts`.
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
 * Index declarations (`./DECLARATIONS.md`): an app says as data what it
 * expects indexed (`IndexDeclaration`), `interpret` turns that into a
 * `TextOf` and a `TimeOf`, and `declaredSearch` serves several, each
 * asked for by name with `x-search.index=name@version`.
 */

export {
  fold,
  jsonText,
  matches,
  matchesWords,
  MAX_TERMS,
  MAX_WORD,
  parseSearch,
  type Search,
  SEARCH_PARAM,
  SearchError,
  type TextOf,
  words,
} from "./text.ts";
export {
  answerPage,
  compareUris,
  INDEX_PARAM,
  isSearch,
  literalScope,
  parseSearchLocator,
  type SearchLocator,
} from "./locator.ts";
export { searchable, type SearchableOptions } from "./scan.ts";
export {
  backfillFts,
  type BackfillResult,
  type BackfillRun,
  FTS_LAYOUT,
  ftsSearch,
  type FtsSearchOptions,
  ftsSearchSchema,
  provisionFtsSearch,
} from "./fts5.ts";
export {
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
  backfillNeo4j,
  type BackfillNeo4jResult,
  type BackfillNeo4jRun,
  foldersOf,
  NEO4J_SEARCH_SCHEMA,
  type Neo4jExecutor,
  type Neo4jRecordSource,
  neo4jSearch,
  type Neo4jSearchOptions,
  orderKey,
  provisionNeo4jSearch,
} from "./neo4j.ts";
export {
  backfillElasticsearchSearch,
  type ElasticsearchBackfillResult,
  type ElasticsearchBackfillRun,
  type ElasticsearchBulkItem,
  type ElasticsearchBulkOp,
  type ElasticsearchRefresh,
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
  declarationKey,
  type Decoder,
  type IndexDeclaration,
  interpret,
  type Interpreted,
  parseDeclaration,
  parseIndexKey,
  type TimeOf,
} from "./declaration.ts";
export {
  declaredSearch,
  type DeclaredSearchOptions,
  indexAsked,
  type Unnamed,
  withIndex,
} from "./declared.ts";
export {
  type ConformanceOptions,
  CORPUS_TEMPLATE,
  searchConformance,
  type SearchSubject,
} from "./conformance.ts";
