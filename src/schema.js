import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  numeric,
  pgTable,
  pgView,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

const amount = (name) => bigint(name, { mode: 'number' });

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    name: text().notNull().unique(),
    keyHash: text('key_hash').notNull().unique(),
    cap: amount('cap').notNull(),
  },
  (table) => [check('users_cap_check', sql`${table.cap} >= 0`)],
);

export const attempts = pgTable(
  'attempts',
  {
    id: serial('id').primaryKey(),
    keyId: integer('key_id')
      .notNull()
      .references(() => users.id),
    requestId: text('request_id').notNull(),
    model: text().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    status: text().notNull().default('pending'),
    reserved: amount('reserved').notNull(),
    input: amount('input_tokens'),
    output: amount('output_tokens'),
    cost: amount('cost_nusd'),
  },
  (table) => [index('by_key').on(table.keyId)],
);

export const balances = pgView('balances', {
  id: integer(),
  name: text(),
  cap: amount('cap'),
  used: amount('used'),
  held: amount('held'),
  cost: amount('cost'),
}).existing();

export const userSpending = pgView('user_spending', {
  username: text(),
  keyId: integer('key_id'),
  totalSpentUsd: numeric('total_spent_usd'),
  tokensUsed: amount('tokens_used'),
  tokensRemaining: amount('tokens_remaining'),
  tokensOnHold: amount('tokens_on_hold'),
  tokenBudget: amount('token_budget'),
}).existing();
