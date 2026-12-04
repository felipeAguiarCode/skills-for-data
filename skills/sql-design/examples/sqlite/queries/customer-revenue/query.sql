WITH captured_by_order AS (
    SELECT p.tenant_id, p.order_id, SUM(p.amount) AS captured_amount
    FROM payments AS p
    WHERE p.tenant_id = :tenant_id AND p.status = 'captured'
    GROUP BY p.tenant_id, p.order_id
), refunded_by_order AS (
    SELECT p.tenant_id, p.order_id, SUM(r.amount) AS refunded_amount
    FROM refunds AS r
    JOIN payments AS p
      ON p.tenant_id = r.tenant_id AND p.id = r.payment_id
    WHERE p.tenant_id = :tenant_id
      AND p.status = 'captured' AND r.status = 'processed'
    GROUP BY p.tenant_id, p.order_id
)
SELECT c.id AS customer_id,
       c.email,
       o.currency,
       COUNT(*) AS order_count,
       SUM(o.total_amount) AS gross_order_amount,
       SUM(COALESCE(cp.captured_amount, 0)
         - COALESCE(rp.refunded_amount, 0)) AS net_captured_amount
FROM orders AS o
JOIN customers AS c
  ON c.tenant_id = o.tenant_id AND c.id = o.customer_id
LEFT JOIN captured_by_order AS cp
  ON cp.tenant_id = o.tenant_id AND cp.order_id = o.id
LEFT JOIN refunded_by_order AS rp
  ON rp.tenant_id = o.tenant_id AND rp.order_id = o.id
WHERE o.tenant_id = :tenant_id
  AND o.created_at >= :start_at AND o.created_at < :end_at
  AND o.currency = :currency
  AND o.status IN ('paid', 'shipped')
  AND c.deleted_at IS NULL
GROUP BY c.id, c.email, o.currency
ORDER BY net_captured_amount DESC, c.id ASC
LIMIT :row_limit;
