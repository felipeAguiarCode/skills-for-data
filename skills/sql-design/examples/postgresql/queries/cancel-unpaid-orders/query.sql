UPDATE sales.orders AS o
SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
WHERE o.tenant_id = $1
  AND o.status = 'pending'
  AND o.created_at < $2
  AND NOT EXISTS (
      SELECT 1 FROM sales.payments AS p
      WHERE p.tenant_id = o.tenant_id AND p.order_id = o.id
        AND p.status = 'captured'
  )
RETURNING o.tenant_id, o.id, o.status, o.updated_at;
