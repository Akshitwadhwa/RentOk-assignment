import { openStore } from './store.js';

const [action, name, value] = process.argv.slice(2);
const cap = Number(value);
if (
  !['issue', 'budget'].includes(action) ||
  !name?.trim() ||
  !/^\d+$/.test(value) ||
  !Number.isSafeInteger(cap)
) {
  console.error(
    'Usage: npm run admin -- <issue|budget> <username> <token-cap>',
  );
  process.exit(1);
}
const store = await openStore();
try {
  if (action === 'issue') console.log(await store.issue(name.trim(), cap));
  else if (await store.setCap(name.trim(), cap)) console.log('Budget updated');
  else throw new Error('Unknown user');
} catch (error) {
  console.error(
    error.cause?.code === '23505'
      ? 'User already has a key'
      : 'Database operation failed',
  );
  process.exitCode = 1;
} finally {
  await store.close();
}
