-- Zero candidatos restantes não substitui a conferência das chaves de RETURNING.
SELECT COUNT(*) AS remaining_candidates
FROM sales.customers AS c
WHERE c.tenant_id = $1
  AND c.deleted_at < $2
  AND NOT EXISTS (
      SELECT 1 FROM sales.orders AS o
      WHERE o.tenant_id = c.tenant_id AND o.customer_id = c.id
  );
