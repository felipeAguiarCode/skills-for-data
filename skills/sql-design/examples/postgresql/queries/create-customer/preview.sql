-- Conferência indicativa: uma linha não reserva o e-mail nem bloqueia concorrência.
SELECT t.id AS tenant_id,
       EXISTS (SELECT 1 FROM sales.customers AS c
               WHERE c.tenant_id = t.id AND c.email = $2) AS email_already_exists
FROM sales.tenants AS t
WHERE t.id = $1;
