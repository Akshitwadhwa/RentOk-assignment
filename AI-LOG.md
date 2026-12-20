# AI log — working notes

Codex (GPT-6) read the brief, checked provider documentation, generated the Node.js backend, wrote offline HTTP tests and drafted documentation. The developer specified private per-person credentials, database token caps, OpenAI followed by real Gemini fallback, and deferred the frontend and deployment.

## Personal review still needed

- Record a specific AI mistake and how you detected it.
- Describe a suggestion you actually overrode and why.
- Trace a request through src/gateway.js, src/store.js and src/providers.js. Document your own checks of credential handling, concurrent reservations and live provider responses.
- Explain one concept you learned from scratch and how you verified your understanding.

At the developer's request, Codex migrated database access to Drizzle ORM. It verified that a temporary database created by the original code retained its key, cap, usage and spend after migration and reopening.

Codex subsequently switched the store to PostgreSQL at the developer's request. It tested the CLI in a separate database and added a race test with 12 concurrent reservations across two pools. Exactly one reservation fit and succeeded.
