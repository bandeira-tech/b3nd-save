# Orgs bench: a search node per org, or shared nodes

The question: route each org's search to the node that holds its data, chosen
by URL, and keep the search nodes abstract enough to shard as needed. Here that
is measured at realistic org counts (100, 1,000 and 5,000, most orgs tiny, a few
large), as one node per org (the natural shard where each org-like unit is one
SQLite-backed Durable Object), against shared nodes holding many orgs, and a
hybrid. Also measured: what moving a grown org onto its own node costs, live.

<!-- RESULTS -->
