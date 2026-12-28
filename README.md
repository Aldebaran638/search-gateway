# Search Gateway

Personal loopback gateway for Brave Search, Exa and Tavily. Python 3.10+ with SQLite, no pip dependencies. Run `python3 gateway.py`, open http://127.0.0.1:4785 and enter the generated `token` from `~/.config/search-gateway/config.json` (owner only). Import keys under each provider using +. Never publish this file or expose the server to a network. The token grants full administrative access.

POST `/v1/search` with `Authorization: Bearer <token>` and JSON `{"query":"example"}`. Returns `provider`, normalized `results` (title, url, snippet) and `attempts` (provider, key fingerprint, HTTP status or 0 for a transport failure). First success wins. Keys rotate by least recent use. A 400 stops the request. Other failures put the key on cooldown before trying the next key. Fallback may send your query to multiple providers and incur additional charges, including after a timeout. Local query logs in `logs.sqlite` are pruned on search after seven days. Status and cooldowns are in memory.

POST `/status` or `/refresh` with the same token and `{}`. Tavily usage is polled once a minute and after success; plan credits exclude pay-as-you-go. Brave rate windows come from search response headers, not a billing balance. For a single Exa team, optionally add `exa_service` (a dedicated service account key) at the top level of the local config for team credits. All Exa keys must belong to that team when enabled. Balances are never summed. Unknown values are not zero. No paid background probes.

Run `python3 -m unittest` for offline tests. When checked out as a submodule use `git submodule update --init apps/search-gateway` from the parent repository.

POST `/v1/fetch` with the same authentication and `{"url":"https://docs.python.org/3/"}` for `markdown` (up to 120000 characters). Only submit public URLs without secrets. Local DNS and URL checks reject private addresses and non-allowlisted query parameters; downstream DNS and redirect handling belong to the external providers. Fetch priority and opt-out are separate from search priority. Global key controls apply to both. No LLM calls.
