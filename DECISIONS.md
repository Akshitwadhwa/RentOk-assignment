# RentOk LLM Gateway
## Design decisions and trade-offs

I built a small HTTP service that lets people use OpenAI and Gemini through a private virtual key. As the administrator, I can give each person a token budget and see how much they’ve spent. The gateway keeps the provider credentials on the server, checks the budget before generation and records usage in PostgreSQL. Users can check their own balance through `GET /usage`.

**Project status** — The backend runs locally. I tested the budget and fallback logic against PostgreSQL with simulated provider responses. Live provider verification and deployment are still pending.

## How one request works

Suppose I give Rahul **10,000 tokens**. He sends his first prompt and asks for a short answer. Here’s what happens between sending the request and seeing his balance change.

1. **Issue the key.** I use the admin command to create Rahul’s account and set his cap. The command prints his virtual key once. PostgreSQL stores a SHA-256 hash of the key.
2. **Identify the caller.** Rahul sends the key as a bearer token with `POST /chat`. The gateway hashes it and looks up the matching account. An invalid key gets a `401` before the prompt reaches a provider.
3. **Reserve the tokens.** OpenAI counts 12 input tokens. Rahul sets `max_output_tokens` to 24, so the gateway reserves 36 tokens. With only 35 available, the gateway would return `429` before generation.
4. **Generate the answer.** The gateway sends the prompt and output limit to OpenAI. The database lock has already been released, so other requests can proceed while Rahul waits.
5. **Record usage and respond.** OpenAI reports 18 output tokens. The gateway records the 12 input and 18 output tokens, releases the unused 6 and returns the answer, model, usage and estimated cost.

| Stage | Tokens used | Tokens on hold | Available balance |
|---|---:|---:|---:|
| Before Rahul sends the prompt | 0 | 0 | 10,000 |
| While he waits for the answer | 0 | 36 | 9,964 |
| After the provider reports usage | 30 | 0 | **9,970** |

Each generation attempt has a key ID, request ID, model, timestamp and status. When a provider reports usage, I also save the token counts and estimated cost. If the gateway tries two providers for one request, both attempts share a request ID. I leave prompts and answers out of the database.

## Five decisions that shaped the gateway

### 1. Why enforce the budget at the gateway?

Rahul could use the same key in Postman and in his own application. If both clients showed 36 tokens remaining, each could independently approve a request for all 36. Even if both clients followed the rules, they would still spend the same balance twice.

I keep the provider keys on the server so every generation goes through one budget check. That makes the gateway a dependency for every request. If it can’t verify the balance, the request stops.

### 2. Why count tokens instead of requests or rupees?

A one-line answer and a long explanation each count as one request, even though they can use very different amounts of the budget. A rupee cap would track money more directly, but it would also depend on model prices and exchange rates. I chose a lifetime token cap per key and report spend separately.

I use the [OpenAI input count](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count/) or [Gemini token count](https://ai.google.dev/gemini-api/docs/tokens) before generation. This adds a network call. Reserving the full output allowance can also reject a request whose eventual answer might have fit. The caller can lower the output limit and try again.

### 3. Why did I switch from SQLite to PostgreSQL?

SQLite was easy to run locally and already protected the budget by serializing writes. I switched because I wanted Rahul and Priya to be able to reserve tokens independently, even if I later run more than one gateway server. PostgreSQL gives me row-level locks at the cost of running a database service and managing its connections.

**What if two requests arrive at the same time?** Suppose Rahul has 50 tokens left and both requests need 36. The first transaction locks his row with `SELECT FOR UPDATE`, checks the balance and records its reservation. The second waits for that lock, then reads the updated balance in a separate query at `READ COMMITTED`. It sees 14 tokens left and returns `429`. Priya’s requests can still reserve tokens against her own row.

#### Why did I choose Drizzle ORM over raw SQL?

When I change Rahul’s budget, I only need to find his account and update one field. I could write that in a single line of SQL. What made me pick Drizzle was how often I use the same tables and columns across the gateway. I define them once in [schema.js](./src/schema.js) and reuse them when I issue a key, check a balance or record usage.

For example, I can refer to `users.keyHash` in JavaScript and Drizzle maps it to `key_hash` in PostgreSQL. It also passes values like Rahul’s username and token cap as query parameters. With raw SQL, I’d write the placeholders and keep track of which value goes where myself.

The trade-off is an extra dependency and another API to learn. I still need to understand how PostgreSQL handles locks and transactions. For example, Drizzle lets me write `.for('update')`, but I still have to decide which row to lock and when to check the balance. For the `balances` view, I kept the calculation in [SQL](./drizzle/0000_gateway.sql) because I find it easier to see how the totals are added up.

I use Drizzle Studio to inspect the `users` and `attempts` tables and the `balances` view. Studio gives me direct editing access, so I keep it local.

### 4. Why Node.js and non-streaming responses?

Most of the work involves waiting for an AI provider or PostgreSQL. Node.js lets me handle another request while the first one waits. Flask could also handle this workload with enough workers or threads. The trade-off with Node.js is that heavy computation on the main thread can slow down every caller. Here, the providers run the models.

I return one complete response and save usage before sending it. Streaming would show Rahul the first words sooner, but I’d also have to handle a caller disconnecting halfway through an answer before the final token count arrives. Writing usage before responding adds database latency and makes the balance available as soon as Rahul receives the answer.

### 5. When should the gateway switch models?

OpenAI is the default. Each token count and generation call has its own 20-second timeout. I handle failures differently depending on what the gateway knows about the first attempt.

| What happens | What the gateway does |
|---|---|
| OpenAI rejects a request because of a provider rate limit | Releases the reservation and tries Gemini once if the shared balance covers it. |
| A provider times out | Returns `504`. If an untried model fits the available balance, the response offers a switch through `suggested_model`. The caller can resend the request with that model. |
| The caller explicitly selects a model | Uses only that model for generation unless the caller submits another request. |
| The provider explicitly refuses the prompt | Stops and returns `422`. |
| The key cannot cover a reservation | Returns `429` before starting that generation. |

Switching can keep the service available, but the answer may differ. Even checking whether a switch is affordable can send the prompt to the second provider for token counting before the caller agrees to another generation.

## How I estimate spend

I multiply the actual input and output counts by their respective rates, add the two amounts and divide by one million. These are the rates configured in [providers.js](./src/providers.js).

| Model | Input per million | Output per million | 12 input + 18 output |
|---|---:|---:|---:|
| [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | $0.75 | $4.50 | $0.000090 |
| [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/pricing) | $0.25 | $1.50 | $0.000030 |

For Rahul’s GPT request, the calculation is `(12 × 0.75 + 18 × 4.50) ÷ 1,000,000 = $0.000090`. At an illustrative ₹90 per dollar, that comes to **₹0.0081**. The gateway reports USD and stores costs in billionths of a dollar so small charges add up without rounding each request to zero. It doesn’t fetch exchange rates or account for free tiers, caching discounts or negotiated prices.

## The decision I’m least confident about

**How long should I keep tokens on hold after a generation times out?** A missing response leaves me with two possibilities. The provider may have generated and billed the answer, or it may have stopped before doing any work.

Releasing the hold immediately lets Rahul try again, but he could spend the same tokens twice. Keeping it protects the cap, but repeated timeouts could leave him with no available balance even if he received no answers. I currently keep the hold and show it separately in `GET /usage`. Estimated spend excludes unresolved attempts.

## What I left out and what I’d do next

I started from an empty directory and focused on the backend and added a minimal chat page for testing. The admin command and Drizzle Studio cover key management and inspection for this version. I skipped a custom dashboard, semantic caching and automatic model selection by task because I wanted to verify the budget and failure cases first.

With another week, I’d prioritize three things.

1. **Resolve uncertain charges.** A crash can leave a reservation pending indefinitely. I’d compare stale attempts with provider records where available and flag the rest for manual review.
2. **Protect the provider accounts.** I’d add key rotation and rate limits on token-count requests. A caller can currently trigger repeated counts without completing a generation.
3. **Keep balance checks fast.** The database currently sums each key’s attempt history. I’d measure how that query performs as the history grows, then introduce transactional counters if needed.
