CREATE TABLE users (
  id serial PRIMARY KEY, name text UNIQUE NOT NULL,
  key_hash text UNIQUE NOT NULL, cap bigint NOT NULL CHECK (cap >= 0)
);
--> statement-breakpoint
CREATE TABLE attempts (
  id serial PRIMARY KEY, key_id integer NOT NULL REFERENCES users(id),
  request_id text NOT NULL, model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending',
  reserved bigint NOT NULL, input_tokens bigint, output_tokens bigint,
  cost_nusd bigint
);
--> statement-breakpoint
CREATE INDEX by_key ON attempts(key_id);
--> statement-breakpoint
CREATE VIEW balances AS
  SELECT u.id, u.name, u.cap,
    COALESCE(sum(a.input_tokens+a.output_tokens),0)::bigint AS used,
    COALESCE(sum(a.reserved),0)::bigint AS held,
    COALESCE(sum(a.cost_nusd),0)::bigint AS cost
  FROM users u LEFT JOIN attempts a ON a.key_id=u.id GROUP BY u.id;
