-- Zero candidatos restantes não substitui a conferência das chaves de RETURNING.
SELECT COUNT(*) AS remaining_candidates
FROM customers AS c
WHERE c.tenant_id = :tenant_id
  AND c.deleted_at < :cutoff_at
  AND NOT EXISTS (
      SELECT 1 FROM orders AS o
      WHERE o.tenant_id = c.tenant_id AND o.customer_id = c.id
  );
