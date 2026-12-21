CREATE VIEW user_spending AS
SELECT name AS username,
       id AS key_id,
       round(cost::numeric / 1000000000, 9) AS total_spent_usd,
       used AS tokens_used,
       greatest(cap - used - held, 0) AS tokens_remaining,
       held AS tokens_on_hold,
       cap AS token_budget
FROM balances;
