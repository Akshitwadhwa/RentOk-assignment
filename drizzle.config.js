import { defineConfig } from 'drizzle-kit';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env');

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.js',
  dbCredentials: { url: process.env.DATABASE_URL },
});
