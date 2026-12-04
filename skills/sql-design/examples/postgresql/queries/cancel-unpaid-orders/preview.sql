-- Mostra até 100 exemplos; total_candidates conta todo o conjunto elegível.
-- Esse LIMIT não limita a escrita em query.sql.
SELECT o.tenant_id, o.id, o.status, o.created_at,
       COUNT(*) OVER () AS total_candidates
FROM sales.orders AS o
WHERE o.tenant_id = $1
  AND o.status = 'pending'
  AND o.created_at < $2
  AND NOT EXISTS (
      SELECT 1 FROM sales.payments AS p
      WHERE p.tenant_id = o.tenant_id AND p.order_id = o.id
        AND p.status = 'captured'
  )
ORDER BY o.created_at, o.id
LIMIT 100;
