UPDATE orders AS o
SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
WHERE o.tenant_id = :tenant_id
  AND o.status = 'pending'
  AND o.created_at < :cutoff_at
  AND NOT EXISTS (
      SELECT 1 FROM payments AS p
      WHERE p.tenant_id = o.tenant_id AND p.order_id = o.id
        AND p.status = 'captured'
  )
RETURNING tenant_id, id, status, updated_at;
