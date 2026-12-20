# RentOk — How I built my LLM gateway

## What I built

I built a small HTTP service in Node.js that sits between a user and two AI providers, OpenAI and Gemini. As the administrator, I can give each user a private virtual key and decide how many tokens they can use. The user sends that key with every request, while the OpenAI and Gemini API keys stay on the server. I can check how much each user has spent in PostgreSQL, and users can check their own usage through the API.

## Moving parts and how a request works

Let's say I give Rahul a budget of 10,000 tokens. Here's what happens when he sends a prompt.

1. **I issue his key.** I run `npm run admin -- issue Rahul 10000` on the backend. The command shows me the virtual key once so I can share it privately with Rahul. PostgreSQL stores a hash of the key and his token cap. I can change the cap later with the admin command or edit the `cap` field in Drizzle Studio.
2. **Rahul sends a request.** He sends his prompt to `POST /chat` with `Authorization: Bearer <virtual_key>`. The gateway hashes the key and looks up the matching user. That's how it knows whose budget to check. There's no separate login screen. An invalid key gets a `401` response.
3. **The gateway checks his balance.** I ask the selected provider to count the input tokens. The gateway adds Rahul's maximum output allowance and checks whether his key has enough tokens available to cover both.
4. **The gateway calls the provider.** I configured OpenAI as the first choice. If OpenAI is unavailable, the gateway can fall back to Gemini. If OpenAI times out, I ask Rahul before starting another generation. He can also choose a model upfront and see which model answered in the response.
5. **The gateway records usage.** Once the provider reports how many tokens it used, I replace the reservation with the actual usage. For each generation attempt, PostgreSQL records the key ID, request ID, model, timestamp and status, along with token counts and estimated cost when available.
6. **Rahul gets the response.** The gateway sends back the complete answer, model name, token counts and estimated cost in USD. Rahul can call `GET /usage` with the same key to check his balance and total estimated spend.

## How do I know how many tokens a request will use?

I can count Rahul's prompt before the model answers, but I don't know how long the answer will be. Suppose OpenAI counts **12 input tokens** and Rahul sets `max_output_tokens` to **24** for this request.

**Reserved tokens = input tokens + maximum output tokens = 12 + 24 = 36.**

If Rahul has 35 tokens available, the gateway returns HTTP `429` before the model starts generating. If he has exactly 36, the request can go through.

Let's say the provider reports that the answer used 18 output tokens. I add those to the 12 input tokens. Rahul used **30 tokens** in total, so I release the 6 he didn't use.

| What happens | Tokens used so far | Tokens on hold | Tokens available |
|---|---:|---:|---:|
| I give Rahul his key | 0 | 0 | 10,000 |
| The gateway reserves 12 + 24 | 0 | 36 | 9,964 |
| The provider reports 12 + 18 | 30 | 0 | 9,970 |
| A second request uses 12 input tokens and all 24 output tokens | 66 | 0 | 9,934 |

Before every request, I calculate what's available by subtracting both the tokens already used and any outstanding reservations from the original cap. If a later request needs more than the available balance, the gateway rejects it.

## How do I estimate the cost in rupees?

I use the input and output rates configured in `src/providers.js`. The rates are quoted per million tokens, so I multiply each rate by the actual number of tokens used and divide the combined amount by 1,000,000.

| Model | USD per million input tokens | USD per million output tokens | Cost for 12 input and 18 output tokens |
|---|---:|---:|---:|
| GPT-5.4 mini | $0.75 | $4.50 | $0.000090 |
| Gemini 3.1 Flash-Lite | $0.25 | $1.50 | $0.000030 |

For Rahul's first request on GPT-5.4 mini, I get `(12 × 0.75 + 18 × 4.50) ÷ 1,000,000 = $0.000090`. The difference between the two input rates is **$0.50 per million tokens**.

To convert dollars to rupees, I multiply the estimated USD cost by the number of rupees per dollar. Using **₹90 per dollar** as an example, the GPT request costs `0.000090 × 90 = ₹0.0081`, or 0.81 paise. At the same exchange rate, the Gemini request would cost ₹0.0027 for the same token counts.

The gateway currently reports estimates in USD. I used a sample exchange rate here to show the calculation. The backend doesn't fetch a live exchange rate or deduct rupees from Rahul's token budget.

## Why did I choose Node.js over Python Flask?

When I looked at what the gateway actually does, most of the time it spends on a request goes into waiting for a reply from OpenAI or Gemini. While Rahul is waiting for his answer, I still want someone else to be able to check their balance. With Node.js, I can use `async/await` to wait for the provider and let the server handle other requests in the meantime.

I could have built this in Flask too. With a typical Flask setup, each request occupies a worker or thread while it waits. For this small service, I preferred the way Node.js handles that waiting. The trade-off is that heavy calculations in JavaScript can block the event loop and slow down everyone else's requests. That was acceptable here because OpenAI and Gemini do the work of running the models.

## Why did I switch from SQLite to PostgreSQL?

I started with SQLite because I could keep the whole database in one file and run the gateway without setting up a database server. It already handled the case where two requests tried to spend Rahul's last few tokens at the same time.

What made me switch was thinking about what happens when Rahul and Priya both send requests. SQLite allows one writer at a time, even when the writes are for different users. With PostgreSQL, I can lock just Rahul's row while I reserve his tokens. Priya's reservation can go ahead at the same time. If I run a second copy of the gateway later, both copies can check the same balances in PostgreSQL.

The trade-off is more setup and maintenance. I now have to keep a database server running, protect its credentials and manage connections. SQLite would have been enough for a small local demo. I chose PostgreSQL because I wanted to keep the same budget checks if I ever deploy the gateway across multiple servers.

## Why did I pick Drizzle Studio?

I wanted to be able to send one request and see exactly what changed in the database. In Rahul's example, I should be able to check where those 30 tokens went and why he has 9,970 left.

I used **Drizzle ORM** in the backend to read and write PostgreSQL data. **Drizzle Studio** gives me a browser view of that same database. I can open `users` to check Rahul's cap, find his request in `attempts`, and check his total usage and estimated spend in `balances`.

I could have written SQL queries each time or built a separate admin dashboard. Studio gave me the view I needed without spending the weekend building a frontend. The trade-off is that Studio gives me direct access to edit database records. I keep it local and use the admin command to issue keys. Users only get access to their own usage through the API.

## Why did I put the budget check in the gateway?

Rahul could use the same key in Postman and in his own application at the same time. Each application would only know about its own requests. The gateway sees both, so it can enforce one shared limit.

For example, if two requests each need 400 tokens and Rahul has 500 left, only one should go through. PostgreSQL locks Rahul's user row while the gateway checks his balance and records the reservation. The second request then sees only 100 tokens available and gets a `429`. The gateway releases the lock before waiting for the AI provider.

## What happens if OpenAI times out?

If Rahul doesn't receive an answer because OpenAI took too long, I want him to know what happened. The gateway returns a timeout (`504`). A timeout alone doesn't tell me whether OpenAI processed the prompt, so I keep the tokens reserved for that generation on hold.

Both models share Rahul's budget. Suppose he has 300 tokens available after the hold. If Gemini counts 50 tokens for his prompt and he wants up to 200 tokens back, the gateway asks him if he'd like to switch to Gemini. It sends the prompt to Gemini to count tokens, but waits for Rahul to confirm before asking Gemini to generate an answer.

Rahul can resend the same request with `"model": "gemini-3.1-flash-lite"`. I check the balance again because he might have used some tokens in the meantime. If he only has 200 tokens available when the timeout happens, I explain that the other model would need 250. He still sees the original timeout.
