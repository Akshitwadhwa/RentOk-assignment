# RentOk LLM gateway

Node.js 24 with built-in HTTP and fetch. Run `npm ci` on a fresh checkout to install Drizzle ORM and the PostgreSQL driver (pg).

The server and admin CLI apply pending Drizzle migrations automatically from `drizzle/` when connecting to PostgreSQL. On a fresh checkout, create a dedicated PostgreSQL database and set `DATABASE_URL` in `.env` to its connection string. Use a role with permission to create schemas and tables. Drizzle mappings live in `src/schema.js`. Back up the database before applying future migrations.

## Try the deployed gateway

Open [RentOk Chat](https://rentok-assignment.onrender.com) with your assigned access key. Choose a model below the prompt or leave **Auto** selected for per-request routing. Greyed-out models need server configuration. The available IDs are listed at `GET /models`.

To test a specific model from zsh, enter your hosted access key at the hidden prompt.

```sh
read -rs 'GATEWAY_KEY?Access key: '
curl -sS https://rentok-assignment.onrender.com/chat \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-5.4-mini","prompt":"What is an API?","max_output_tokens":128}'
unset GATEWAY_KEY
```

## Gateway design choices

- **Language, framework, datastore and host.** I wrote the gateway in JavaScript on Node.js 24. Its built-in HTTP server handles the routes, and `fetch` calls the providers. A Render web service serves both the API and the chat page. Drizzle ORM and the `pg` driver connect it to PostgreSQL 16 on Render. I chose PostgreSQL because a row lock lets two requests for the same key safely compete for the last available tokens.
- **Budget and estimated cost.** I chose a lifetime token cap per key. Counting requests would treat a one-line reply and a long explanation equally. A ₹ cap would also depend on model prices and exchange rates. Before generation, the gateway reserves the provider’s input count plus the requested output allowance. Once usage arrives, it records the actual counts and releases the unused allowance. Estimated USD is `(input tokens × input rate + output tokens × output rate) / 1,000,000`, using the model’s configured USD rates per million tokens. For example, 12 input and 18 output tokens on GPT-5.4 mini give `(12 × 0.75 + 18 × 4.50) / 1,000,000 = $0.000090`. [Configured rates](./src/providers.js)
- **Sync vs. async usage logging.** The database calls use `async/await`. Each request waits for PostgreSQL to record its generation attempt and usage before returning a successful answer. This adds a database round trip, but a caller can immediately check the updated spend through `GET /usage`. Logging in a background worker could return the answer sooner, but I’d need a durable queue and retry handling to avoid losing charges.
- **Request and response schema.** I use one small gateway contract for both providers. Callers send `prompt` and optionally `model` and `max_output_tokens` to `POST /chat`. The gateway translates the prompt into OpenAI’s `input` or Gemini’s `contents`, then returns one non-streaming JSON response with `text`, the answering model, the request ID, token counts and estimated cost. Clients can switch providers with the same request shape. Provider-specific features such as tool calls are outside this contract.
- **Caching.** The gateway has no exact-match or semantic answer cache. It keeps prompts and answers out of PostgreSQL. Sending the same prompt twice can therefore incur two provider charges. I accepted that cost because two similar prompts can require different answers, and I wanted each completed generation tied to its own usage record.

## Gateway API

`POST /chat` takes a single text prompt. The output allowance defaults to 256 and accepts 16–4096. Success includes text, request ID, model, truncation flag, input and output token counts and estimated USD for the returned generation. `GET /usage` totals all metered attempts for the authenticated key, including any billed attempts before fallback. `GET /health` checks process availability only.

### Switching models after a timeout

Omit `model` for Auto. With both providers configured, try “Translate hello to French” for Gemini or “Debug this SQL query” for GPT. Auto uses Gemini for recognized routine prompts up to 1,200 characters and 512 requested output tokens. Complex signals, larger requests and unclear tasks go to GPT. With OpenAI alone, every Auto request uses GPT. Successful replies include `model` and `routing_reason`. Auto can try the other provider once on ordinary errors. See [the policy and trade-offs](DECISIONS.md).

Set `model` to `gpt-5.4-mini` or `gemini-3.1-flash-lite` to use only that model.

A timeout returns HTTP 504 with `error: "provider_timeout"` and a `message`. The gateway may send the prompt to the other provider for token counting. If the untried model fits the available balance, the response includes `suggested_model`. To accept, repeat `POST /chat` with the same prompt and output limit and add the suggested model, as shown below.

```json
{"prompt":"Explain a database index in one sentence.","max_output_tokens":128,"model":"gemini-3.1-flash-lite"}
```

The gateway checks the shared budget again before generating. A timed-out generation retains its reservation until reconciled.

Invalid input returns 400 or 413, bad keys 401, blocked content 422, insufficient budget 429 and unavailable providers 502. Reduce the requested output limit if the full allowance does not fit.

## Verification and hosting

Run `npm test` as a non-root user on macOS or Linux with PostgreSQL 16 tools (`initdb`, `pg_ctl`) on PATH. Tests create a disposable PostgreSQL cluster using a private Unix socket. Tests substitute HTTP responses only inside the test suite. To verify live fallback locally, temporarily set the OpenAI key to an invalid value, restart, and repeat the example with a working Gemini key. Check the returned model and restore the original setting. Live requests may incur charges.

Use HTTPS and point every instance and the admin CLI at the same PostgreSQL database. Keep DATABASE_URL private and use TLS for remote database connections. Never log Authorization headers. Both providers may receive the same prompt.

Inspect recent generation attempts using psql.

```sql
SELECT key_id, request_id, created_at, model, status, reserved,
       input_tokens, output_tokens, cost_nusd / 1e9 AS estimated_usd
FROM attempts ORDER BY id DESC LIMIT 20;
```

## Browse PostgreSQL with Drizzle Studio

With PostgreSQL running and the schema initialized, run `npm run studio` from the project root and open [Drizzle Studio](https://local.drizzle.studio). The local process listens on 127.0.0.1:4983 and uses DATABASE_URL from .env. The gateway can be stopped while inspecting data.

Open **public → user_spending** for one row per user. Match `key_id` to `attempts.key_id`. The `total_spent_usd` column sums estimated charges across all metered attempts. Unresolved holds reduce available tokens and are shown separately. Refresh to see new activity.

Open **users** for names and token caps, **attempts** for generation history, or **balances** for per-user totals. Remaining tokens are cap minus used and held. Divide cost or cost_nusd by 1,000,000,000 to get USD. Empty tables are expected until you issue keys and send requests.

Studio can edit the database. Keep it local, use the admin CLI to issue keys, and stop Studio with Ctrl+C in its terminal when done.

## Deploy to Render

The [Blueprint](./render.yaml) provisions a Node.js web service and PostgreSQL 16 in Singapore. Review [free plan limits](https://render.com/docs/free) before deploying. Free databases expire after 30 days.

1. In Render, create a Blueprint from the private GitHub repository and select the main branch. Grant Render access to this repository.
2. Enter the OpenAI and Gemini credentials when prompted. Render supplies the internal database URL and port. The server applies migrations on startup.
3. Check the service URL at `/health` and open `/` for the chatbot. The new database starts empty. Local users, virtual keys and usage history stay on your machine.
4. To issue a hosted key from your Mac or inspect hosted data with Drizzle Studio, allow only your current IP in the Render database's Networking settings. Use the external database URL with TLS in a separate terminal session. In zsh:

```sh
read -rs 'DATABASE_URL?Render external database URL: '
export DATABASE_URL
npm run admin -- issue evaluator 10000
npm run studio
```

Save the displayed virtual key privately and use it to test the deployed chatbot. Stop Studio with Ctrl+C and run `unset DATABASE_URL` when done. Remove the external access rule afterwards. Keep Studio off the public web service.
