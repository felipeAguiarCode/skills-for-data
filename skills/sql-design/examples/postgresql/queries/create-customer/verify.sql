SELECT c.tenant_id, c.id, c.email, c.deleted_at
FROM sales.customers AS c
WHERE c.tenant_id = $1 AND c.email = $2;
