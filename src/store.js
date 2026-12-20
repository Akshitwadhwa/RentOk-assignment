import { Pool } from 'pg';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import { attempts, balances, users } from './schema.js';
import { createHash, randomBytes } from 'node:crypto';

const hash = (key) => createHash('sha256').update(key).digest('hex');

export async function openStore(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('Set DATABASE_URL in .env');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  pool.on('error', () => console.error('Idle PostgreSQL connection failed'));
  const db = drizzle(pool);
  try {
    // Serialize migrations when the CLI and server start together.
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(7284351)`);
      await migrate(tx, {
        migrationsFolder: fileURLToPath(
          new URL('../drizzle/', import.meta.url),
        ),
      });
    });
  } catch (err) {
    await pool.end();
    throw new Error(
      'PostgreSQL initialization failed. Check DATABASE_URL and migration permissions. Code: ' +
        (err.cause?.code ?? err.code ?? 'unknown'),
    );
  }
  return {
    close: () => pool.end(),
    async issue(name, cap) {
      const key = 'rk_' + randomBytes(32).toString('hex');
      await db.insert(users).values({ name, keyHash: hash(key), cap });
      return key;
    },
    async setCap(name, cap) {
      return (await db.update(users).set({ cap }).where(eq(users.name, name)))
        .rowCount;
    },
    async authenticate(key) {
      const [user] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.keyHash, hash(key)));
      return user?.id;
    },
    async usage(id) {
      const [{ name, cap, used, held, cost }] = await db
        .select()
        .from(balances)
        .where(eq(balances.id, id));
      return {
        key_id: id,
        user: name,
        token_cap: cap,
        used,
        held,
        remaining: Math.max(0, cap - used - held),
        estimated_usd: cost / 1e9,
      };
    },
    reserve(id, requestId, model, amount) {
      return db.transaction(
        async (tx) => {
          // A separate READ COMMITTED statement sees reservations committed while waiting.
          await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, id))
            .for('update');
          const [balance] = await tx
            .select()
            .from(balances)
            .where(eq(balances.id, id));
          if (!balance || amount > balance.cap - balance.used - balance.held)
            return null;
          const [attempt] = await tx
            .insert(attempts)
            .values({ keyId: id, requestId, model, reserved: amount })
            .returning({ id: attempts.id });
          return attempt.id;
        },
        { isolationLevel: 'read committed' },
      );
    },
    async finish(attempt, status, usage) {
      await db
        .update(attempts)
        .set({
          status,
          input: usage?.input ?? null,
          output: usage?.output ?? null,
          cost: usage?.cost ?? null,
          reserved: status === 'unknown' ? undefined : 0,
        })
        .where(and(eq(attempts.id, attempt), eq(attempts.status, 'pending')));
    },
  };
}
