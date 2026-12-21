# RentOk LLM Gateway
## Design decisions and trade-offs

I built a Node.js gateway and a simple chat page where each user signs in with a personal access key. I can set a lifetime token cap for each key and check the total estimated spend in Drizzle Studio. The gateway keeps provider credentials on the server, checks the balance before generation and logs usage in PostgreSQL. The chat gives a plain limit message when a request exceeds its budget. Detailed usage is available through the authenticated `GET /usage` API.

**Deployment status** — RentOk Chat runs on Render with PostgreSQL 16. The hosted database records a successful GPT-5.4 mini response. At the time of this check, the live model list returned only `gpt-5.4-mini`, so Rahul can select GPT or Auto and both use GPT. Enabling Gemini on Render requires a working `GEMINI_API_KEY`. I tested switching in both directions with simulated provider responses. [Live model list](https://rentok-assignment.onrender.com/models)

## How one request works

```text
Chat page or API client
  ↓ POST /chat with the user's key
Node.js gateway → PostgreSQL checks the key and available balance
  ↓
Router honors a manual choice or picks a model for this task
  ↓
Provider counts the prompt → PostgreSQL reserves input + maximum output
  ↓
Provider generates the answer → PostgreSQL records usage and releases unused tokens
  ↓
Client receives the answer, model, token counts and estimated cost
```

Suppose I give Rahul **10,000 tokens**. He selects GPT-5.4 mini, sends his first prompt and asks for a short answer. Here’s what happens between sending the request and seeing his balance change.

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

For this version, I gave each key one token pool so Rahul can use his allowance across models. In a later version, I could give his key a separate allowance for each model. I’d size each pool around the model’s input and output prices, its output limits and the tasks Rahul expects to run on it. If a request switched models, the gateway would check the destination model’s pool before reserving tokens for that attempt.

I use the [OpenAI input count](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count/) or [Gemini token count](https://ai.google.dev/gemini-api/docs/tokens) before generation. This adds a network call. Reserving the full output allowance can also reject a request whose eventual answer might have fit. The caller can lower the output limit and try again.

### 3. Why did I switch from SQLite to PostgreSQL?

SQLite was easy to run locally and already protected the budget by serializing writes. I switched because I wanted Rahul and Priya to be able to reserve tokens independently, even if I later run more than one gateway server. PostgreSQL gives me row-level locks at the cost of running a database service and managing its connections.

#### Concurrency when two requests use the same key

Suppose Rahul has 50 tokens left on his key and sends two requests at the same time. After counting each prompt and adding its output allowance, the gateway needs to reserve 36 tokens for each request.

1. The first transaction locks Rahul’s user row with `SELECT FOR UPDATE`, reads `cap − used − held`, records a 36-token reservation and commits. The lock is released before generation starts.
2. The second transaction takes the same lock, waiting if necessary. It reads the balance in a separate statement at `READ COMMITTED` so it sees the first transaction’s committed reservation. While those 36 tokens are held, only 14 are available. The gateway returns `429` before sending the second generation request.
3. When the first provider reports usage, the gateway replaces the hold with the actual token count. A later request can spend the remaining balance. Priya’s key has its own row and budget.

I verified this in [the PostgreSQL concurrency test](./test/gateway.test.js). I sent 12 simultaneous reservation attempts across two connection pools. Each needed all 100 available tokens. Exactly one succeeded and the other 11 were denied. The lock lasts only through the balance check and reservation. If two requests both fit, both can generate answers concurrently.

#### Why did I choose Drizzle ORM over raw SQL?

When I change Rahul’s budget, I only need to find his account and update one field. I could write that in a single line of SQL. What made me pick Drizzle was how often I use the same tables and columns across the gateway. I define them once in [schema.js](./src/schema.js) and reuse them when I issue a key, check a balance or record usage.
The trade-off is an extra dependency and another API to learn. I still need to understand how PostgreSQL handles locks and transactions. For example, Drizzle lets me write `.for('update')`, but I still have to decide which row to lock and when to check the balance. For the `balances` view, I kept the calculation in [SQL](./drizzle/0000_gateway.sql) because I find it easier to see how the totals are added up.

To answer “How much has this key spent?”, I open [user_spending](./drizzle/0001_user_spending.sql) in Drizzle Studio. Each row shows the username, numeric key ID, total estimated USD spend, token cap, tokens used, tokens on hold and remaining balance. It includes users with zero requests. I can match the ID to `attempts.key_id` to inspect individual charges without exposing the original key. I run Studio locally because it can edit the database.

### 4. Why Node.js and non-streaming responses?

Most of the work involves waiting for an AI provider or PostgreSQL. Node.js lets me handle another request while the first one waits. Flask could also handle this workload with enough workers or threads. The trade-off with Node.js is that heavy computation on the main thread can slow down every caller. Here, the providers run the models.

I return one complete response and save usage before sending it. Streaming would show Rahul the first words sooner, but I’d also have to handle a caller disconnecting halfway through an answer before the final token count arrives. Writing usage before responding adds database latency and makes the balance available as soon as Rahul receives the answer.

### 5. When should the gateway switch models?

Rahul can choose **Auto**, **GPT-5.4 mini** or **Gemini 3.1 Flash-Lite** below the prompt and change his choice before each message. The chat enables the models returned by `GET /models`. Choosing a model sends its ID in `POST /chat` and limits generation to that model for that request. Choosing Auto omits the `model` field and runs the router for each new prompt. Each successful reply shows the model that answered and why it was selected.

With both providers configured, I run a small rule in `src/router.js` before counting tokens on every Auto request.

| Example | First choice | Why |
|---|---|---|
| “Translate hello to French” | Gemini 3.1 Flash-Lite | A short, well-defined transformation is a good place to save money. |
| “What is wrong with this SQL?” | GPT-5.4 mini | The SQL signal overrides the simple opening. Even a short question can require debugging. |
| “Help me plan this migration” | GPT-5.4 mini | When the task is unclear, I’d rather pay more than risk an answer that needs a second attempt. |

I use Gemini for recognized greetings, simple definitions, translations, summaries and edits up to 1,200 characters with at most 512 requested output tokens. Code fences and words like “debug”, “compare” or “prove” override that rule. Everything else goes to GPT. These cutoffs limit the size of tasks I send to the cheaper model. They are starting assumptions, separate from the provider token count used for budgeting.

Always using GPT would be simpler, but Gemini costs about two-thirds less for the same token counts at the rates below. Always using Gemini could mean paying for a second answer on difficult tasks. A separate AI classifier would add latency and another possible failure to every request. The local rule is fast, testable and easy to explain in the chat through `routing_reason`. Its English keywords can miss routine prompts in other languages or mistake a hard question for a simple one. I’d compare quality, retries and cost per useful answer on a labeled set of prompts before tuning the thresholds.

#### Fallback policy after a provider fails

Each token count and each generation has its own 20-second timeout. In Auto, an ordinary provider error can trigger one attempt with the other configured model. Retrying a rate-limited provider immediately could repeat the failure. A generation timeout leaves the charge uncertain, so Rahul decides whether to spend tokens on another attempt.

| What happens | What the gateway does |
|---|---|
| The first provider rate-limits an Auto generation | Releases the rejected attempt’s hold. Counts the prompt with the other provider and tries it once if the balance covers it. This works in either direction. A successful fallback shows the answering model and both models’ input and output rates. |
| A provider times out in Auto or manual mode | Returns `504`. If an untried configured model can count the prompt and fits the balance, the chat shows the relative input and output prices and a **Switch** button. Clicking it submits the same prompt as a new request for that model. The gateway checks the balance again. |
| Rahul manually picks a model and it fails with an ordinary provider error | Returns `502` after that model fails. Rahul can resend the prompt with the same model, choose another available model, or return to Auto. |
| The provider explicitly refuses the prompt | Stops and returns `422`. |
| The key cannot cover a reservation | Returns `429` before starting that generation. |

If there’s no configured alternative, the gateway cannot offer a switch. If all available routes fail without a timeout or refusal, the gateway returns `502`. A count timeout happens before a reservation. A generation timeout leaves the reservation on hold. Server errors and missing usage can also leave an uncertain charge. If I try a second provider, I require enough available tokens for a separate reservation.

Switching can keep the service available, but the answer may differ. Even checking whether a switch is affordable can send the prompt to the second provider for token counting before the caller agrees to another generation.

## How I estimate spend

I multiply the actual input and output counts by their respective rates, add the two amounts and divide by one million. These are the rates configured in [providers.js](./src/providers.js).

| Model | Input per million | Output per million | 12 input + 18 output |
|---|---:|---:|---:|
| [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | $0.75 | $4.50 | $0.000090 |
| [Gemini 3.1 Flash-Lite](https://ai.google.dev/gemini-api/docs/pricing) | $0.25 | $1.50 | $0.000030 |

**What changes when I switch?** At these rates, Gemini costs 66.7% less per input token and 66.7% less per output token. The chat compares both rates before a suggested switch and after an automatic fallback. It doesn’t promise a cheaper final bill. Each model counts the prompt separately and may produce a different length answer.

For example, suppose GPT counts 12 input tokens and Gemini counts 15 for the same prompt. At a 24-token output limit I need 36 available tokens for GPT or 39 for Gemini. With 37 available, only GPT fits, even though Gemini has the lower price. I only count the provider being considered, and I charge actual usage once it reports back. The gateway doesn’t run both models to compare costs.

For Rahul’s GPT request, the calculation is `(12 × 0.75 + 18 × 4.50) ÷ 1,000,000 = $0.000090`. At an illustrative ₹90 per dollar, that comes to **₹0.0081**. The gateway reports USD and stores costs in billionths of a dollar so small charges add up without rounding each request to zero. It doesn’t fetch exchange rates or account for free tiers, caching discounts or negotiated prices.

## The decision I’m least confident about

**How long should I keep tokens on hold after a generation times out?** A missing response leaves me with two possibilities. The provider may have generated and billed the answer, or it may have stopped before doing any work.

Releasing the hold immediately lets Rahul try again, but he could spend the same tokens twice. Keeping it protects the cap, but repeated timeouts could leave him with no available balance even if he received no answers. I currently keep the hold and show it separately in `GET /usage`. Estimated spend excludes unresolved attempts.

## What I left out

I started from an empty directory and built a minimal chat page where users can enter their key and send a prompt. I left out a custom admin dashboard because I could already issue keys and change token caps from the CLI, then check each key’s spend in Drizzle Studio. That gave me time to test what happens when two requests compete for the last tokens or a provider times out. I deferred semantic caching because reusing an answer for a similar question could give someone the wrong information.

## What I’d build next

My next admin feature would be a dashboard for managing customer keys. Today, if Rahul asks why his request was rejected, I open Drizzle Studio to check his balance and switch to the CLI if I need to adjust his cap. In the dashboard, I’d look up Rahul and see his cap, tokens used, tokens on hold, remaining balance and estimated spend together. I could open his recent attempts to see which model ran and whether it timed out, then change his cap if appropriate. I’d also be able to issue a new customer’s key from the same admin-only page.

## Where it breaks and what I’d fix with one more week

1. **A crash can leave Rahul’s budget tied up.** If the gateway reserves tokens and stops before recording the outcome, the reservation survives the restart. Rahul’s next request can get a `429` even if he never received the first answer. I’d fix this first by checking stale attempts against provider records where available and flagging uncertain charges for manual review.
2. **Token counting can consume provider quota.** The gateway asks the provider to count the prompt before it knows whether the full request fits. Repeated requests can use up provider rate limits even when none reaches generation. I’d rate-limit count requests per key and add key rotation so I can replace a misused key.
3. **Long usage histories can slow down new requests.** PostgreSQL sums a key’s attempt history while checking its balance. As that history grows, a concurrent request for the same key may wait longer for the row lock. I’d measure reservation latency as the history grows and, if the sum becomes the bottleneck, update per-key totals in the same transaction as each reservation or settlement.
