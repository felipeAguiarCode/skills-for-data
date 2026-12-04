-- Snapshot didático PostgreSQL 14+. Dados de exemplo são sintéticos.
-- IDs de clientes e pedidos só são únicos dentro do tenant.
CREATE SCHEMA sales;

CREATE TABLE sales.tenants (
    id UUID NOT NULL PRIMARY KEY,
    name TEXT NOT NULL
);

CREATE TABLE sales.customers (
    tenant_id UUID NOT NULL REFERENCES sales.tenants (id),
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    email TEXT NOT NULL,
    deleted_at TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, email)
);

CREATE TABLE sales.products (
    tenant_id UUID NOT NULL REFERENCES sales.tenants (id),
    id UUID NOT NULL,
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, sku)
);

CREATE TABLE sales.orders (
    tenant_id UUID NOT NULL REFERENCES sales.tenants (id),
    id UUID NOT NULL,
    customer_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
    currency CHAR(3) NOT NULL,
    total_amount NUMERIC(14, 2) NOT NULL CHECK (total_amount >= 0),
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, customer_id) REFERENCES sales.customers (tenant_id, id)
);

CREATE TABLE sales.order_items (
    tenant_id UUID NOT NULL,
    order_id UUID NOT NULL,
    line_number INTEGER NOT NULL CHECK (line_number > 0),
    product_id UUID NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(14, 2) NOT NULL CHECK (unit_price >= 0),
    PRIMARY KEY (tenant_id, order_id, line_number),
    FOREIGN KEY (tenant_id, order_id) REFERENCES sales.orders (tenant_id, id),
    FOREIGN KEY (tenant_id, product_id) REFERENCES sales.products (tenant_id, id)
);

CREATE TABLE sales.payments (
    tenant_id UUID NOT NULL,
    id UUID NOT NULL,
    order_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'captured', 'failed')),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, order_id) REFERENCES sales.orders (tenant_id, id)
);

CREATE TABLE sales.refunds (
    tenant_id UUID NOT NULL,
    id UUID NOT NULL,
    payment_id UUID NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'processed', 'failed')),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES sales.payments (tenant_id, id)
);

CREATE INDEX orders_tenant_created ON sales.orders (tenant_id, created_at, id);
CREATE INDEX orders_customer ON sales.orders (tenant_id, customer_id);
CREATE INDEX payments_order ON sales.payments (tenant_id, order_id);
CREATE INDEX refunds_payment ON sales.refunds (tenant_id, payment_id);
