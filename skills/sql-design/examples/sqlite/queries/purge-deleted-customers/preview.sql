-- Amostra de até 100; a exclusão cobre todos os candidatos do predicado.
SELECT c.tenant_id, c.id, c.email, c.deleted_at,
       COUNT(*) OVER () AS total_candidates
FROM customers AS c
WHERE c.tenant_id = :tenant_id
  AND c.deleted_at < :cutoff_at
  AND NOT EXISTS (
      SELECT 1 FROM orders AS o
      WHERE o.tenant_id = c.tenant_id AND o.customer_id = c.id
  )
ORDER BY c.deleted_at, c.id
LIMIT 100;
