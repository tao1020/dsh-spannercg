# dsh-spannercg

A read-only SpannerCG dashboard and agent tools for DeepSeek Harness. Independent community integration, not a Google product.

Requires DeepSeek Harness `0.3.0-rc.4` or `0.4.0-alpha.1` (compatible with both engine lines).

## Connect

1. Follow the [SpannerCG local Omni guide](https://github.com/cloudspannerecosystem/spannercg#run-locally-with-spanner-omni-instead-of-cloud-spanner) to set up a development instance and index a small, non-sensitive sample repository. Indexing is a separate operation; review source storage and exclusions first.
2. Use a local Omni instance or an authenticated tunnel that ends inside the machine or VM running Omni. Keep the database on loopback. Never expose the unauthenticated database to a LAN or the internet. If using WSL, Windows localhost may point at a different process.
3. Set the plugin's `endpoint` to the local listener (default `127.0.0.1:15000`). The plugin does not inherit the CLI's cloud configuration. Check the listener identity before connecting.
4. Select **SpannerCG** in the left sidebar (or **Settings → SpannerCG**) and refresh the repository list. If unavailable, check that the instance, registry and any tunnel are running before troubleshooting symbol searches.

Only repositories whose latest indexing job is `DONE` and have no active job are listed or searchable. A repository that is first-time indexing, refreshing, failed, abandoned, or only partially written is therefore hidden rather than presented as a complete graph. This check cannot make an in-place refresh atomic; if an index already running outside the dashboard changes a graph while it is being read, refresh after the job completes.

The status shows the local time each check finished and the most recent successful catalog load. If a later check fails, the last successfully loaded repository names remain visible as a disabled, stale reference until the check recovers. “Local loopback forward” describes the plugin's connection to its configured endpoint; the plugin cannot tell whether the underlying tunnel currently uses LAN or Tailscale.

The repository catalog is read in bounded keyset pages of 20 rows (at most 201 rows), so a large one-shot read does not stall the status screen. A successful directory of repository IDs and their graph database names is cached locally at `$XDG_CACHE_HOME/dsh-spannercg/catalog.json` (or `~/.cache/dsh-spannercg/catalog.json`); the cache contains no source code. When present, the dashboard performs a 2.5-second health probe with one retry, displays the cached directory immediately with a cached-data notice, and refreshes it in the background. If the health probe still fails, the cached dashboard automatically retries with exponential backoff from 3 to 30 seconds and returns to online when service recovers; manual refresh cancels the pending retry and starts immediately. Symbol lookup for a cached ready repository uses that mapping directly and binds a lowercase value to the indexed `nodes.name_lower` column, avoiding a costly registry lookup and a non-sargable lower() expression during maintenance. Both catalog loading and symbol lookups allow up to 20 seconds while Omni compacts; if a lookup still times out or is unavailable, the agent tool returns a grep fallback instead of retrying indefinitely. The dashboard also enforces a 25-second RPC watchdog, so an unanswered request becomes a retryable timeout instead of leaving the loading indicator running forever.

## Query an existing graph

Use `spannercg_list_repos` to identify the repository. In the dashboard, enter `repo:sample calculateTotal` (replace both example values). With exactly one repository, `calculateTotal` is enough. The equivalent agent tool is `spannercg_explore` with `{"query":"repo:sample calculateTotal"}`.

Both tools carry DSH prompt guidance that is shown automatically while they are available: for navigation in an already-indexed repository, prefer listing repositories and looking up the exact symbol for definitions and adjacent callers or callees before broad text search. The plugin cannot force a model to obey that preference; if the graph is unavailable, not ready, or the task needs exhaustive search, the agent should fall back to normal file reads and grep.

Symbol names match exactly, ignoring case. Results describe definitions and adjacent relationships, not an exhaustive transitive impact analysis. Coverage depends on the upstream index and its freshness. Query results sent to an agent can enter model context; only query repositories you are authorized to share with that model.
