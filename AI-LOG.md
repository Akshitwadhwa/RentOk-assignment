# AI-LOG: how I used AI

For token handling and virtual keys, I gave instructions one feature at a time and checked each proposal against what I wanted. I kept control over which edits went ahead.

## Tools and what each one did

| Tool | Used for |
|---|---|
| Codex (GPT-6.1 Astra Medium) | Read the brief, checked provider documentation, generated the Node.js backend, wrote offline HTTP tests and drafted documentation. |
| Claude Code | Reviewed the implementation and tested provider failure cases. |

**What I specified to Codex.** I specified private per-person credentials, database-backed token caps and OpenAI as the primary provider with Gemini as the fallback. I initially deferred the frontend and deployment.

I migrated database access to Drizzle ORM. Codex checked that a temporary database retained its key, cap, usage and spend after migration and reopening. I later asked Codex to switch the store to PostgreSQL.

**What I asked Claude to do.** After Codex finished the initial implementation, I asked Claude Code to review the gateway against the assignment brief and help clarify the trade-offs in `DECISIONS.md`.

## Where the AI was wrong

**The missing cost calculation.** After I selected the boilerplate and explained the assignment, Codex started building the frontend and backend in one pass. I wanted each request’s cost to stay in sync with its token usage.

- **How I caught it.** In the first version, I noticed that the backend tracked tokens, but the calculation was missing.
- **What the calculation needed.** It needed to apply the model’s input and output rates to the corresponding token counts to work out what that request cost.

## Where I overrode the AI

**Hosting and database.** Codex suggested Vercel as the easiest option for hosting the gateway with PostgreSQL. I needed a hosted PostgreSQL database, so I chose Render for the gateway and database and Drizzle as the ORM. I suspect my past use of Vercel may have influenced the suggestion, but that is only a guess.

**Backend runtime.** Codex also asked whether I wanted to implement the backend in Python. I preferred to keep the existing Node.js stack. Switching to Python would have meant changing the runtime, dependencies and deployment setup. For this project, I judged that extra deployment work unnecessary.

## Decisions Claude made

- **How to test failures.** Claude checked failure cases with simulated providers and a temporary PostgreSQL database.
- **What to flag in the review.** Its review showed how a failed OpenAI generation could leave tokens on hold even when Gemini returned an answer.

## Staying in control of code I didn't type

| Area | Evidence |
|---|---|
| Editing instructions | I put editing instructions in Markdown files and told Codex to name the file it planned to change before editing. |
| Budget display | The first frontend showed the cost per prompt and how many tokens the user had left. I asked for those figures to be part of the admin view. On the user side, I wanted a clear error when the remaining tokens could not cover a request. |
| Virtual keys | I also caught a proposal to let users enter their own provider API keys. In my design, I issue each user a virtual gateway key and keep the provider credentials on the server. I corrected that part myself. |
| Automated budget checks | Codex tested the CLI in a separate database and added a test with 12 concurrent reservations across two connection pools. Exactly one reservation fit and succeeded in that run. The automated reservation test covered what happens when requests compete for the same balance. |
| Simulated provider calls | The provider tests used simulated responses to check the output limit sent to each provider and whether Gemini fallback respected the same user’s cap. |

## What I had to learn from scratch

I already understood the basics of how LLMs tokenize text. What I learned this weekend was how to use a model’s token count to enforce a budget for one person. In a team, everyone can use the same gateway with their own virtual key. That key tells the gateway whose balance to check, whether the request goes to OpenAI or Gemini. Building this feature also taught me how to work with AI while keeping control of the design one decision at a time.

- **How the reservation works.** For example, if a key has 40 tokens left, a 10-token prompt with a 20-token output limit puts 30 tokens on hold. If the model uses 8 output tokens, the request uses 18 tokens in total. The gateway releases the unused 12, leaving 22 available on that key.
- **How I checked my understanding.** I had used Drizzle before. This time I used Drizzle Studio to check how a request was linked to a user’s virtual key and how that user’s usage showed up in their balance. That helped me connect the budget calculation to the records behind it.

## Changes to ask for next

1. An authenticated live provider call remains to be verified.
