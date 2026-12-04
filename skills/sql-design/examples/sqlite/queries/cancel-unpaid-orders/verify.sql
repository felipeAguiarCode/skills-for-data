-- Após a escrita, zero significa nenhum candidato restante naquele snapshot.
-- Use as chaves retornadas pela escrita para conferir exatamente o conjunto alterado.
SELECT COUNT(*) AS remaining_candidates
FROM orders AS o
WHERE o.tenant_id = :tenant_id
  AND o.status = 'pending'
  AND o.created_at < :cutoff_at
  AND NOT EXISTS (
      SELECT 1 FROM payments AS p
      WHERE p.tenant_id = o.tenant_id AND p.order_id = o.id
        AND p.status = 'captured'
  );
