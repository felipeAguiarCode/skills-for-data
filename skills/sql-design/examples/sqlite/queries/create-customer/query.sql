INSERT INTO customers (tenant_id, email)
VALUES (:tenant_id, :email)
RETURNING tenant_id, id, email;
