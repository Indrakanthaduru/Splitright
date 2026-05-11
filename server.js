const express = require("express");
const path = require("path");
const fs = require("fs");
const initSqlJs = require("sql.js");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const DB_PATH = path.join(__dirname, "data.db");

let db;

async function initDB() {
  const SQL = await initSqlJs();

  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      paid_by INTEGER NOT NULL,
      date TEXT NOT NULL,
      FOREIGN KEY (paid_by) REFERENCES members(id)
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS expense_splits (
      expense_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      share REAL NOT NULL,
      FOREIGN KEY (expense_id) REFERENCES expenses(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );
  `);

  saveDB();
  console.log("Database ready.");
}

function saveDB() {
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function query(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function run(sql, params = []) {
  db.run(sql, params);
  saveDB();
}

// ── Members ──────────────────────────────────────────────────────────────────

app.get("/api/members", (req, res) => {
  const members = query("SELECT * FROM members ORDER BY name");
  res.json(members);
});

app.post("/api/members", (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: "Name required" });
  try {
    run("INSERT INTO members (name) VALUES (?)", [name.trim()]);
    const member = query("SELECT * FROM members WHERE name = ?", [name.trim()]);
    res.json(member[0]);
  } catch (e) {
    res.status(400).json({ error: "Member already exists" });
  }
});

app.delete("/api/members/:id", (req, res) => {
  run("DELETE FROM expense_splits WHERE member_id = ?", [req.params.id]);
  run("DELETE FROM expenses WHERE paid_by = ?", [req.params.id]);
  run("DELETE FROM members WHERE id = ?", [req.params.id]);
  res.json({ success: true });
});

// ── Expenses ─────────────────────────────────────────────────────────────────

app.get("/api/expenses", (req, res) => {
  const expenses = query(`
    SELECT e.id, e.description, e.amount, e.date,
           m.name AS paid_by_name, e.paid_by
    FROM expenses e
    JOIN members m ON e.paid_by = m.id
    ORDER BY e.date DESC, e.id DESC
  `);

  for (const exp of expenses) {
    exp.splits = query(`
      SELECT m.name, es.share
      FROM expense_splits es
      JOIN members m ON es.member_id = m.id
      WHERE es.expense_id = ?
    `, [exp.id]);
  }

  res.json(expenses);
});

app.post("/api/expenses", (req, res) => {
  const { description, amount, paid_by, date, split_among } = req.body;

  if (!description || !amount || !paid_by || !split_among || split_among.length === 0) {
    return res.status(400).json({ error: "All fields required" });
  }

  const share = parseFloat((amount / split_among.length).toFixed(2));

  run(
    "INSERT INTO expenses (description, amount, paid_by, date) VALUES (?, ?, ?, ?)",
    [description, amount, paid_by, date || new Date().toISOString().split("T")[0]]
  );

  const expenseId = query("SELECT last_insert_rowid() AS id")[0].id;

  for (const memberId of split_among) {
    run(
      "INSERT INTO expense_splits (expense_id, member_id, share) VALUES (?, ?, ?)",
      [expenseId, memberId, share]
    );
  }

  res.json({ success: true, id: expenseId });
});

app.delete("/api/expenses/:id", (req, res) => {
  run("DELETE FROM expense_splits WHERE expense_id = ?", [req.params.id]);
  run("DELETE FROM expenses WHERE id = ?", [req.params.id]);
  res.json({ success: true });
});

// ── Settlement Algorithm ──────────────────────────────────────────────────────

app.get("/api/settle", (req, res) => {
  const members = query("SELECT * FROM members");
  if (members.length === 0) return res.json([]);

  // Build balance map: positive = owed money, negative = owes money
  const balance = {};
  for (const m of members) balance[m.id] = { name: m.name, amount: 0 };

  // Add what each person paid
  const paid = query("SELECT paid_by, SUM(amount) AS total FROM expenses GROUP BY paid_by");
  for (const p of paid) {
    if (balance[p.paid_by]) balance[p.paid_by].amount += p.total;
  }

  // Subtract what each person owes (their shares)
  const owed = query("SELECT member_id, SUM(share) AS total FROM expense_splits GROUP BY member_id");
  for (const o of owed) {
    if (balance[o.member_id]) balance[o.member_id].amount -= o.total;
  }

  // Greedy debt-minimization algorithm
  const creditors = []; // people who are owed money
  const debtors = [];   // people who owe money

  for (const id in balance) {
    const b = balance[id];
    if (b.amount > 0.01) creditors.push({ name: b.name, amount: b.amount });
    else if (b.amount < -0.01) debtors.push({ name: b.name, amount: -b.amount });
  }

  creditors.sort((a, b) => b.amount - a.amount);
  debtors.sort((a, b) => b.amount - a.amount);

  const transactions = [];
  let i = 0, j = 0;

  while (i < creditors.length && j < debtors.length) {
    const settle = Math.min(creditors[i].amount, debtors[j].amount);
    transactions.push({
      from: debtors[j].name,
      to: creditors[i].name,
      amount: parseFloat(settle.toFixed(2))
    });
    creditors[i].amount -= settle;
    debtors[j].amount -= settle;
    if (creditors[i].amount < 0.01) i++;
    if (debtors[j].amount < 0.01) j++;
  }

  res.json(transactions);
});

// ── Start ─────────────────────────────────────────────────────────────────────

initDB().then(() => {
  app.listen(3000, () => console.log("Server running → http://localhost:3000"));
});