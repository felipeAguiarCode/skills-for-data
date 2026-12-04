SELECT c.tenant_id, c.id, c.email, c.deleted_at
FROM customers AS c
WHERE c.tenant_id = :tenant_id AND c.email = :email;
