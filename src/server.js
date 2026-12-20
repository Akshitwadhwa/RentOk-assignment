import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { openStore } from './store.js';
import { providers } from './providers.js';
import { gateway } from './gateway.js';

const local = process.argv.includes('--local');
function configuredProviders() {
  // In local mode changes to the two provider keys take effect on the next message.
  const env = local ? { ...process.env, ...readLocalEnv() } : process.env;
  if (!env.OPENAI_API_KEY?.trim()) return [];
  const routes = providers(env);
  return env.GEMINI_API_KEY?.trim() ? routes : routes.slice(0, 1);
}

function readLocalEnv() {
  try {
    return parseEnv(readFileSync('.env', 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

const routes = configuredProviders();
if (!local && !routes.length) {
  console.error('Set OPENAI_API_KEY in .env before starting.');
  process.exit(1);
}
const port = Number(process.env.PORT || 3000);
gateway(await openStore(), local ? configuredProviders : routes).listen(
  port,
  local ? '127.0.0.1' : undefined,
  () => console.log('Gateway listening on port', port),
);
