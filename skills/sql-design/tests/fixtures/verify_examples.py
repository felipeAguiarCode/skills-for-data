"""Exercise only synthetic SQLite :memory: fixtures; never a production database."""
from pathlib import Path
import json
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[2]

def database():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    db.executescript((ROOT / "examples/sqlite/schema/schema.sql").read_text())
    db.executemany("INSERT INTO tenants VALUES (?, ?)", [("a", "Alpha"), ("b", "Beta")])
    db.executemany("INSERT INTO customers (tenant_id,id,email,deleted_at) VALUES (?,?,?,?)", [
        ("a", "c1", "ana@example.invalid", None), ("a", "c2", "bruno@example.invalid", None),
        ("a", "c3", "removed@example.invalid", "2025-01-01T00:00:00Z"),
        ("a", "d1", "orphan@example.invalid", "2025-01-01T00:00:00Z"),
        ("a", "d2", "active@example.invalid", None),
        ("a", "d3", "recent@example.invalid", "2026-02-01T00:00:00Z"),
        ("a", "d4", "boundary@example.invalid", "2026-01-01T00:00:00Z"),
        ("b", "c1", "other@example.invalid", None),
        ("b", "d1", "other-orphan@example.invalid", "2025-01-01T00:00:00Z"),
    ])
    db.executemany("INSERT INTO products VALUES (?,?,?,?)", [("a","p1","SKU-1","Product"),("b","p1","SKU-1","Other")])
    orders = [
        ("a","o1","c1","paid","BRL",100,"2026-01-01T00:00:00Z"),
        ("a","o2","c1","shipped","BRL",50,"2026-01-15T00:00:00Z"),
        ("a","o3","c2","paid","BRL",70,"2026-01-10T00:00:00Z"),
        ("a","o-before","c1","paid","BRL",900,"2025-12-31T23:59:59Z"),
        ("a","o-end","c1","paid","BRL",900,"2026-02-01T00:00:00Z"),
        ("a","o-usd","c1","paid","USD",900,"2026-01-10T00:00:00Z"),
        ("a","o-deleted","c3","paid","BRL",900,"2026-01-10T00:00:00Z"),
        ("a","o-void","c1","cancelled","BRL",900,"2026-01-10T00:00:00Z"),
        ("a","w1","c1","pending","BRL",100,"2025-01-01T00:00:00Z"),
        ("a","w2","c1","pending","BRL",100,"2025-01-01T00:00:00Z"),
        ("a","w3","c1","pending","BRL",100,"2025-01-01T00:00:00Z"),
        ("a","w4","c1","pending","BRL",100,"2026-01-01T00:00:00Z"),
        ("b","w1","c1","pending","BRL",100,"2025-01-01T00:00:00Z"),
        ("b","o1","c1","paid","BRL",1000,"2026-01-10T00:00:00Z"),
    ]
    db.executemany("INSERT INTO orders (tenant_id,id,customer_id,status,currency,total_amount,created_at) VALUES (?,?,?,?,?,?,?)", orders)
    db.executemany("INSERT INTO order_items VALUES (?,?,?,?,?,?)", [("a","o1",1,"p1",1,60),("a","o1",2,"p1",1,40)])
    payments = [("a","p1","o1","captured",60),("a","p2","o1","captured",40),
        ("a","p3","o2","captured",50),("a","p4","o3","captured",70),
        ("a","p5","o1","failed",999),("a","pw2","w2","failed",100),
        ("a","pw3","w3","captured",100),("b","p1","o1","captured",1000)]
    payments += [("a","p-"+o,o,"captured",900) for o in ["o-before","o-end","o-usd","o-deleted","o-void"]]
    db.executemany("INSERT INTO payments VALUES (?,?,?,?,?,?)", [(*row,"2026-03-01T00:00:00Z") for row in payments])
    db.executemany("INSERT INTO refunds VALUES (?,?,?,?,?,?)", [
        ("a","r1","p1","processed",10,"2026-03-02T00:00:00Z"),
        ("a","r2","p1","processed",10,"2026-03-02T00:00:00Z"),
        ("a","r3","p2","processed",5,"2026-03-02T00:00:00Z"),
        ("a","r4","p3","pending",49,"2026-03-02T00:00:00Z"),
        ("a","r5","p5","processed",999,"2026-03-02T00:00:00Z"),
        ("b","r1","p1","processed",100,"2026-03-02T00:00:00Z"),
    ])
    db.commit()
    return db

def query(slug, name="query.sql"):
    return (ROOT / "examples/sqlite/queries" / slug / name).read_text()

def revenue_case():
    db = database()
    bindings = dict(tenant_id="a",start_at="2026-01-01T00:00:00Z",end_at="2026-02-01T00:00:00Z",currency="BRL",row_limit=10)
    rows = db.execute(query("customer-revenue"), bindings).fetchall()
    assert rows == [("c1","ana@example.invalid","BRL",2,150,125),("c2","bruno@example.invalid","BRL",1,70,70)], rows
    # Requested limit is applied after ranking, not before aggregation.
    bindings["row_limit"] = 1
    assert db.execute(query("customer-revenue"), bindings).fetchall() == rows[:1]
    bindings["start_at"] = bindings["end_at"]
    bindings["end_at"] = "2026-03-01T00:00:00Z"
    assert db.execute(query("customer-revenue"), bindings).fetchone()[3:] == (1,900,900)
    db.close()
    return {"rows": rows, "checks": ["fanout", "repeated-refund-values", "tenant", "currency", "soft-delete", "time-boundaries", "limit-after-ranking"]}

def update_case(sample=False):
    db = database()
    if sample:
        db.executemany("INSERT INTO orders (tenant_id,id,customer_id,status,currency,total_amount,created_at) VALUES ('a',?,'c1','pending','BRL',1,'2025-01-01T00:00:00Z')", [(f"extra-{i:03}",) for i in range(105)])
    bindings = dict(tenant_id="a",cutoff_at="2026-01-01T00:00:00Z")
    before = db.execute(query("cancel-unpaid-orders","preview.sql"), bindings).fetchall()
    expected_count = 107 if sample else 2
    assert len(before) == min(100,expected_count)
    assert all(row[-1] == expected_count for row in before)
    changed = db.execute(query("cancel-unpaid-orders"),bindings).fetchall()
    assert len(changed) == expected_count
    assert all(row[0] == "a" and row[2] == "cancelled" for row in changed)
    if not sample: assert {row[1] for row in changed} == {"w1","w2"}
    untouched = db.execute("SELECT tenant_id,id,status FROM orders WHERE (tenant_id='a' AND id IN ('w3','w4')) OR (tenant_id='b' AND id='w1') ORDER BY tenant_id,id").fetchall()
    assert untouched == [("a","w3","pending"),("a","w4","pending"),("b","w1","pending")], untouched
    assert db.execute(query("cancel-unpaid-orders","verify.sql"),bindings).fetchone() == (0,)
    db.close()
    return {"changed":len(changed), "preview_rows":len(before), "protected":untouched}

def delete_case():
    db = database()
    bindings = dict(tenant_id="a",cutoff_at="2026-01-01T00:00:00Z")
    before = db.execute(query("purge-deleted-customers","preview.sql"), bindings).fetchall()
    assert len(before) == 1 and before[0][1] == "d1" and before[0][-1] == 1
    removed = db.execute(query("purge-deleted-customers"),bindings).fetchall()
    assert removed == [("a","d1","orphan@example.invalid")], removed
    remaining = db.execute("SELECT tenant_id,id FROM customers WHERE id IN ('c3','d1','d2','d3','d4') ORDER BY tenant_id,id").fetchall()
    assert remaining == [("a","c3"),("a","d2"),("a","d3"),("a","d4"),("b","d1")], remaining
    assert db.execute(query("purge-deleted-customers","verify.sql"),bindings).fetchone() == (0,)
    db.close()
    return {"removed":removed,"protected":remaining}

def insert_case():
    db = database()
    bindings = dict(tenant_id="a",email="new@example.invalid")
    assert db.execute(query("create-customer","preview.sql"),bindings).fetchone() == ("a",0)
    added = db.execute(query("create-customer"),bindings).fetchone()
    assert added[0] == "a" and len(added[1]) == 32 and added[2] == bindings["email"]
    assert db.execute(query("create-customer","verify.sql"),bindings).fetchone() == (*added,None)
    try:
        db.execute(query("create-customer"),bindings)
    except sqlite3.IntegrityError:
        pass
    else:
        raise AssertionError("Same-tenant duplicate must fail")
    bindings["tenant_id"] = "b"
    assert db.execute(query("create-customer"),bindings).fetchone()[0] == "b"
    bindings["tenant_id"] = "absent"
    try:
        db.execute(query("create-customer"),bindings)
    except sqlite3.IntegrityError:
        pass
    else:
        raise AssertionError("Missing tenant must fail FK")
    db.close()
    return {"inserted":1,"same_tenant_duplicate_rejected":True,"other_tenant_allowed":True,"missing_tenant_rejected":True}

if sqlite3.sqlite_version_info < (3,35,0):
    raise SystemExit("These fixtures require SQLite >= 3.35 for RETURNING")
CASES = {"revenue":revenue_case,"update":update_case,"update-sample":lambda:update_case(True),"delete":delete_case,"insert":insert_case}
case = sys.argv[1]
result = CASES[case]()
print(json.dumps({"case":case,"passed":True,"database":"SQLite :memory:","sqliteVersion":sqlite3.sqlite_version,"observed":result}))
