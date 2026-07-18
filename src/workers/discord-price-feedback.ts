import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type FeedbackLabel = 'good' | 'bad' | 'maybe' | 'bought' | 'passed';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQLITE_FILE = process.env.PRICE_BOT_SQLITE_FILE || path.resolve(__dirname, '../../.price-bot.sqlite');
const VALID_LABELS = new Set<FeedbackLabel>(['good', 'bad', 'maybe', 'bought', 'passed']);
const SELF_TEST = process.env.PRICE_BOT_FEEDBACK_SELF_TEST === 'true';

function usage(): never {
  console.log(`Usage:
  tsx src/workers/discord-price-feedback.ts list
  tsx src/workers/discord-price-feedback.ts mark <alert_id> <good|bad|maybe|bought|passed> [note]
  tsx src/workers/discord-price-feedback.ts summary`);
  process.exit(1);
}

function ensureFeedbackTable(db: any) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(alert_id) REFERENCES alert_snapshots(id)
    );
    CREATE INDEX IF NOT EXISTS idx_alert_feedback_alert_created ON alert_feedback(alert_id, created_at DESC);
  `);
}

async function runSelfTest() {
  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE alert_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        family_key TEXT NOT NULL,
        title TEXT NOT NULL,
        retailer TEXT NOT NULL,
        category TEXT,
        price REAL NOT NULL,
        original_price REAL,
        discount_percentage REAL NOT NULL,
        confidence INTEGER NOT NULL,
        tier TEXT NOT NULL,
        anomaly_type TEXT NOT NULL,
        quality_reasons TEXT NOT NULL,
        image_url TEXT,
        sent_at TEXT NOT NULL,
        buy_score INTEGER,
        decision_label TEXT
      );
      INSERT INTO alert_snapshots (
        url, family_key, title, retailer, category, price, original_price, discount_percentage,
        confidence, tier, anomaly_type, quality_reasons, image_url, sent_at, buy_score, decision_label
      ) VALUES (
        'https://example.com/a', 'fam', 'Feedback self-test alert', 'newegg', 'gpu',
        99, 199, 50, 90, 'RESALE', 'resale_margin', 'clean', NULL,
        '2026-01-01T00:00:00.000Z', 88, 'READY_TO_BUY'
      );
    `);
    ensureFeedbackTable(db);
    db.prepare('INSERT INTO alert_feedback (alert_id, label, note, created_at) VALUES (?, ?, ?, ?)').run(
      1,
      'good',
      'solid margin',
      new Date().toISOString()
    );
    const row = db
      .prepare('SELECT label, note FROM alert_feedback WHERE alert_id = 1 ORDER BY created_at DESC LIMIT 1')
      .get() as { label: string; note: string };
    if (row.label !== 'good') throw new Error('Expected feedback label to persist');
    if (row.note !== 'solid margin') throw new Error('Expected feedback note to persist');
    console.log('feedback self-test passed');
  } finally {
    db.close();
  }
}

async function main() {
  if (SELF_TEST) {
    await runSelfTest();
    return;
  }

  const [command, idRaw, labelRaw, ...noteParts] = process.argv.slice(2);
  if (!command) usage();

  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync(SQLITE_FILE);

  try {
    ensureFeedbackTable(db);

    if (command === 'list') {
      const rows = db
        .prepare(
          `SELECT a.id, a.tier, a.retailer, substr(a.title, 1, 72) AS title, a.price,
                  a.buy_score, a.decision_label,
                  (SELECT label FROM alert_feedback f WHERE f.alert_id = a.id ORDER BY f.created_at DESC LIMIT 1) AS feedback
           FROM alert_snapshots a
           ORDER BY a.sent_at DESC
           LIMIT 20`
        )
        .all() as Record<string, unknown>[];
      console.table(rows);
      return;
    }

    if (command === 'summary') {
      const rows = db
        .prepare(
          `SELECT label, COUNT(*) AS count
           FROM alert_feedback
           GROUP BY label
           ORDER BY count DESC, label ASC`
        )
        .all() as Record<string, unknown>[];
      console.table(rows);
      return;
    }

    if (command === 'mark') {
      const alertId = Number.parseInt(idRaw ?? '', 10);
      const label = labelRaw as FeedbackLabel;
      if (!Number.isInteger(alertId) || alertId <= 0 || !VALID_LABELS.has(label)) usage();

      const alert = db.prepare('SELECT id, title FROM alert_snapshots WHERE id = ?').get(alertId) as
        | { id: number; title: string }
        | undefined;
      if (!alert) throw new Error(`No alert_snapshots row found for id ${alertId}`);

      const note = noteParts.join(' ').trim() || null;
      db.prepare('INSERT INTO alert_feedback (alert_id, label, note, created_at) VALUES (?, ?, ?, ?)').run(
        alertId,
        label,
        note,
        new Date().toISOString()
      );
      console.log(`marked alert ${alertId} as ${label}: ${alert.title}`);
      return;
    }

    usage();
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
