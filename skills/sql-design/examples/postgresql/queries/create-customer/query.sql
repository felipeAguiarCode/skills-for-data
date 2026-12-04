INSERT INTO sales.customers (tenant_id, email)
VALUES ($1, $2)
RETURNING tenant_id, id, email;
