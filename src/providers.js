// Rates are integer nano-USD per token for standard text traffic.
export function providers(env, transport = fetch) {
  const openai = 'gpt-5.4-mini';
  const gemini = 'gemini-3.1-flash-lite';
  const openaiRates = { input: 750, output: 4500 };
  const geminiRates = { input: 250, output: 1500 };
  async function post(url, headers, body) {
    const response = await transport(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('Provider error'), {
        status: response.status,
      });
    }
    return response.json();
  }
  const responses = (path, body) =>
    post(
      'https://api.openai.com/v1/responses' + path,
      { Authorization: 'Bearer ' + env.OPENAI_API_KEY },
      { model: openai, ...body },
    );
  const google = (method, prompt, options) =>
    post(
      'https://generativelanguage.googleapis.com/v1beta/models/' +
        gemini +
        ':' +
        method,
      { 'x-goog-api-key': env.GEMINI_API_KEY },
      { contents: [{ role: 'user', parts: [{ text: prompt }] }], ...options },
    );
  return [
    {
      model: openai,
      tier: 'capable',
      rates: openaiRates,
      async count(input) {
        return (await responses('/input_tokens', { input })).input_tokens;
      },
      async generate(input, limit) {
        const data = await responses('', {
          input,
          max_output_tokens: limit,
          store: false,
          reasoning: { effort: 'none' },
        });
        const parts = data.output?.flatMap((item) => item.content ?? []) ?? [];
        return {
          text: parts
            .filter((p) => p.type === 'output_text')
            .map((p) => p.text)
            .join(''),
          blocked:
            parts.some((p) => p.type === 'refusal') ||
            data.incomplete_details?.reason === 'content_filter',
          truncated: data.status === 'incomplete',
          usage: meter(
            data.usage?.input_tokens,
            data.usage?.output_tokens,
            openaiRates,
          ),
        };
      },
    },
    {
      model: gemini,
      tier: 'economy',
      rates: geminiRates,
      async count(prompt) {
        return (await google('countTokens', prompt)).totalTokens;
      },
      async generate(prompt, limit) {
        const data = await google('generateContent', prompt, {
          generationConfig: { maxOutputTokens: limit },
        });
        const candidate = data.candidates?.[0];
        const meta = data.usageMetadata;
        const input = meta?.promptTokenCount;
        return {
          text: candidate?.content?.parts
            ?.filter((p) => !p.thought)
            .map((p) => p.text)
            .join(''),
          blocked:
            Boolean(data.promptFeedback?.blockReason) ||
            [
              'SAFETY',
              'BLOCKLIST',
              'PROHIBITED_CONTENT',
              'RECITATION',
            ].includes(candidate?.finishReason),
          truncated: candidate?.finishReason === 'MAX_TOKENS',
          // Include thinking tokens in the output charge.
          usage: meter(input, meta?.totalTokenCount - input, geminiRates),
        };
      },
    },
  ];
}

function meter(input, output, rates) {
  if (![input, output].every((n) => Number.isSafeInteger(n) && n >= 0))
    return null;
  return { input, output, cost: input * rates.input + output * rates.output };
}
