-- Conferência indicativa: uma linha não reserva o e-mail nem bloqueia concorrência.
SELECT t.id AS tenant_id,
       EXISTS (SELECT 1 FROM customers AS c
               WHERE c.tenant_id = t.id AND c.email = :email) AS email_already_exists
FROM tenants AS t
WHERE t.id = :tenant_id;
