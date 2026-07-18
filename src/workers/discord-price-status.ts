import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQLITE_FILE = process.env.PRICE_BOT_SQLITE_FILE || path.resolve(__dirname, '../../.price-bot.sqlite');

function printTable(title: string, rows: Record<string, unknown>[]) {
  console.log(`\n${title}`);
  if (rows.length === 0) {
    console.log('  none');
    return;
  }

  console.table(rows);
}

async function main() {
  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync(SQLITE_FILE, { readOnly: true });

  try {
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name)
    );
    const counts = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM products) AS products,
          (SELECT COUNT(*) FROM price_history) AS price_points,
          (SELECT COUNT(*) FROM target_health) AS targets,
          (SELECT COUNT(*) FROM alert_snapshots) AS alerts`
      )
      .get() as Record<string, unknown>;

    console.log(`SQLite: ${SQLITE_FILE}`);
    console.table([counts]);

    printTable(
      'Top Product Sources',
      db
        .prepare(
          `SELECT retailer, COUNT(*) AS products
           FROM products
           GROUP BY retailer
           ORDER BY products DESC
           LIMIT 12`
        )
        .all() as Record<string, unknown>[]
    );

    printTable(
      'Target Health',
      db
        .prepare(
          `SELECT retailer, last_product_count AS products, successes, failures, skip_until, last_error
           FROM target_health
           ORDER BY last_product_count DESC, failures ASC
           LIMIT 20`
        )
        .all() as Record<string, unknown>[]
    );

    printTable(
      'Recent Products',
      db
        .prepare(
          `SELECT retailer, substr(title, 1, 70) AS title, last_price AS price, last_seen_at
           FROM products
           ORDER BY last_seen_at DESC
           LIMIT 10`
        )
        .all() as Record<string, unknown>[]
    );

    printTable(
      'Recent Alerts',
      db
        .prepare(
          `SELECT a.id, a.tier, a.retailer, substr(a.title, 1, 70) AS title, a.price,
                  a.discount_percentage AS discount, a.buy_score,
                  ${
                    tables.has('alert_feedback')
                      ? "(SELECT label FROM alert_feedback f WHERE f.alert_id = a.id ORDER BY f.created_at DESC LIMIT 1)"
                      : 'NULL'
                  } AS feedback,
                  a.sent_at
           FROM alert_snapshots a
           ORDER BY a.sent_at DESC
           LIMIT 10`
        )
        .all() as Record<string, unknown>[]
    );
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
