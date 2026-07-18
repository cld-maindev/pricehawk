import 'dotenv/config';
import * as cheerio from 'cheerio';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAnomaly } from '@/lib/analysis/detection';
import type { Product } from '@/types';
import type { Browser } from 'playwright';

type TargetKind = 'html' | 'feed' | 'api';
type AdapterName = 'generic' | 'newegg' | 'rss' | 'bestbuy';

type SelectorConfig = {
  container: string;
  title: string;
  price: string;
  originalPrice?: string;
  link: string;
  image?: string;
};

type TargetConfig = {
  retailer: string;
  url: string;
  category?: string;
  lane?: ResaleLane;
  kind?: TargetKind;
  adapter?: AdapterName;
  selectors?: SelectorConfig;
};

type SeenProduct = {
  title: string;
  price: number;
  originalPrice?: number;
  alertedPrice?: number;
  lastSeenAt: string;
};

type State = Record<string, SeenProduct>;

type ProductMemory = SeenProduct & {
  history: number[];
};

type BotStore = {
  getMemory(url: string): ProductMemory | undefined;
  wasFamilyAlerted(familyKey: string, currentPrice: number): boolean;
  shouldSkipTarget(key: string): boolean;
  recordTargetResult(key: string, target: TargetConfig, productCount: number, error?: unknown): Promise<void>;
  markAlerted(product: Product): Promise<void>;
  recordAlertSnapshot(candidate: Candidate): Promise<void>;
  recordProducts(products: Product[]): Promise<void>;
  close(): Promise<void>;
};

type AlertTier = 'WATCH' | 'HOT' | 'ERROR?' | 'RESALE' | 'OPENBOX_RESALE' | 'TOOL_RESALE' | 'CAR_RESALE';
type ResaleLane = 'pc' | 'openbox' | 'tool' | 'car';
type ResalePath = 'local' | 'shipped';
type BuyDecision = 'WATCH' | 'READY_TO_BUY' | 'NEEDS_REVIEW' | 'REJECTED';
type AutomationMode = 'off' | 'prepare' | 'auto_cart' | 'auto_buy';
type CompConfidence = 'none' | 'weak' | 'fair' | 'strong';

type RetailerReliabilityRule = {
  retailer: string;
  scoreAdjustment: number;
  tags: string[];
  riskFlags?: string[];
};

type ConditionProfile = {
  allowed: string[];
  rejected: string[];
};

type ResaleEstimate = {
  lane: ResaleLane;
  path: ResalePath;
  resaleValue: number;
  resaleProfit: number;
  resaleMargin: number;
  resaleConfidence: number;
  condition: ConditionProfile;
  localOnly?: boolean;
  storePickupOnly?: boolean;
  kitBreakoutValue?: number;
  riskTier?: string;
  riskFlags: string[];
};

type EbayCompSummary = {
  source: 'ebay-sold';
  query: string;
  count: number;
  median: number;
  low: number;
  high: number;
  newestSoldAt?: string;
};

type Candidate = Product & {
  anomalyType: string;
  confidence: number;
  discountPercentage: number;
  tier: AlertTier;
  familyKey: string;
  qualityReasons: string[];
  resaleValue?: number;
  resaleProfit?: number;
  resaleMargin?: number;
  resalePath?: ResalePath;
  resaleLane?: ResaleLane;
  conditionSummary?: string;
  compSource?: string;
  compQuery?: string;
  compCount?: number;
  compMedian?: number;
  compRange?: string;
  compConfidence?: CompConfidence;
  compNotes?: string[];
  buyPrepMaxPrice?: number;
  buyPrepVenue?: string;
  buyPrepNet?: number;
  buyPrepAction?: string;
  buyPrepChecklist?: string[];
  buyScore?: number;
  buyScoreReasons?: string[];
  buyDecision?: BuyDecision;
  automationMode?: AutomationMode;
  decisionReasons?: string[];
  riskFlags?: string[];
  localOnly?: boolean;
  storePickupOnly?: boolean;
  kitBreakoutValue?: number;
};

const DEFAULT_TARGETS: TargetConfig[] = [
  {
    retailer: 'bestbuy',
    url: 'https://www.bestbuy.com/site/electronics/computers-pcs/abcat0500000.c?id=abcat0500000',
    category: 'electronics',
    selectors: {
      container: '.sku-item',
      title: '.sku-header a',
      price: '.priceView-customer-price span',
      originalPrice: '.pricing-price__regular-price',
      link: '.sku-header a',
      image: '.product-image',
    },
  },
  {
    retailer: 'target',
    url: 'https://www.target.com/c/electronics/-/N-5xtg6',
    category: 'electronics',
    selectors: {
      container: '[data-test="product-card"]',
      title: '[data-test="product-title"]',
      price: '[data-test="current-price"] span',
      originalPrice: '[data-test="comparison-price"]',
      link: '[data-test="product-title"]',
      image: '[data-test="product-image"] img',
    },
  },
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TARGETS_FILE =
  process.env.PRICE_BOT_TARGETS_FILE || path.resolve(__dirname, '../../config/pc-retailers.json');
const DEFAULT_FEEDS_FILE =
  process.env.PRICE_BOT_FEEDS_FILE || path.resolve(__dirname, '../../config/pc-feeds.json');
const DEFAULT_APIS_FILE =
  process.env.PRICE_BOT_APIS_FILE || path.resolve(__dirname, '../../config/pc-apis.json');
const DEFAULT_OPENBOX_FILE =
  process.env.PRICE_BOT_OPENBOX_TARGETS_FILE || path.resolve(__dirname, '../../config/resale-openbox-retailers.json');
const DEFAULT_TOOL_FILE =
  process.env.PRICE_BOT_TOOL_TARGETS_FILE || path.resolve(__dirname, '../../config/resale-tool-retailers.json');
const DEFAULT_CAR_FILE =
  process.env.PRICE_BOT_CAR_TARGETS_FILE || path.resolve(__dirname, '../../config/resale-car-retailers.json');
const DEFAULT_RELIABILITY_FILE =
  process.env.PRICE_BOT_RETAILER_RELIABILITY_FILE || path.resolve(__dirname, '../../config/retailer-reliability.json');
const STATE_FILE = process.env.PRICE_BOT_STATE_FILE || path.resolve(__dirname, '../../.price-bot-state.json');
const SQLITE_FILE = process.env.PRICE_BOT_SQLITE_FILE || path.resolve(__dirname, '../../.price-bot.sqlite');
const USE_SQLITE = process.env.PRICE_BOT_USE_SQLITE !== 'false';
const LOOP = process.env.PRICE_BOT_LOOP === 'true';
const INTERVAL_MS = Number.parseInt(process.env.PRICE_BOT_INTERVAL_MS || '900000', 10);
const FETCH_TIMEOUT_MS = Number.parseInt(process.env.PRICE_BOT_FETCH_TIMEOUT_MS || '20000', 10);
const PLAYWRIGHT_FALLBACK = process.env.PRICE_BOT_PLAYWRIGHT_FALLBACK !== 'false';
const PLAYWRIGHT_TIMEOUT_MS = Number.parseInt(process.env.PRICE_BOT_PLAYWRIGHT_TIMEOUT_MS || '30000', 10);
const TARGET_DELAY_MS = Number.parseInt(process.env.PRICE_BOT_TARGET_DELAY_MS || '1000', 10);
const MAX_PER_RUN = Number.parseInt(process.env.PRICE_BOT_MAX_ALERTS || '5', 10);
const MIN_CONFIDENCE = Number.parseInt(process.env.PRICE_BOT_MIN_CONFIDENCE || '70', 10);
const MIN_ALERT_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_MIN_ALERT_DISCOUNT || '30', 10);
const MIN_WATCH_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_MIN_WATCH_DISCOUNT || '35', 10);
const MIN_HOT_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_MIN_HOT_DISCOUNT || '50', 10);
const MIN_ERROR_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_MIN_ERROR_DISCOUNT || '80', 10);
const MIN_CROSS_STORE_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_CROSS_STORE_DROP_PERCENT || '35', 10);
const HISTORY_LIMIT = Number.parseInt(process.env.PRICE_BOT_HISTORY_LIMIT || '30', 10);
const TARGET_FAILURE_SKIP_COUNT = Number.parseInt(process.env.PRICE_BOT_TARGET_FAILURE_SKIP_COUNT || '3', 10);
const TARGET_SKIP_MINUTES = Number.parseInt(process.env.PRICE_BOT_TARGET_SKIP_MINUTES || '60', 10);
const DRY_RUN = process.env.PRICE_BOT_DRY_RUN === 'true';
const TEST_SEND = process.env.PRICE_BOT_TEST_SEND === 'true';
const SELF_TEST = process.env.PRICE_BOT_SELF_TEST === 'true';
const FAMILY_DEDUP_DROP_PERCENT = Number.parseInt(process.env.PRICE_BOT_FAMILY_DEDUP_DROP_PERCENT || '10', 10);
const DEFAULT_MAX_SANE_PRICE = Number.parseInt(process.env.PRICE_BOT_MAX_SANE_PRICE || '8000', 10);
const RESALE_ALERTS = process.env.PRICE_BOT_RESALE_ALERTS !== 'false';
const RESALE_MIN_PROFIT = Number.parseInt(process.env.PRICE_BOT_RESALE_MIN_PROFIT || '60', 10);
const RESALE_MIN_MARGIN_PERCENT = Number.parseInt(process.env.PRICE_BOT_RESALE_MIN_MARGIN_PERCENT || '18', 10);
const RESALE_FEE_PERCENT = Number.parseFloat(process.env.PRICE_BOT_RESALE_FEE_PERCENT || '13.25');
const RESALE_LOCAL_FEE_PERCENT = Number.parseFloat(process.env.PRICE_BOT_RESALE_LOCAL_FEE_PERCENT || '0');
const RESALE_TAX_PERCENT = Number.parseFloat(process.env.PRICE_BOT_RESALE_TAX_PERCENT || '8.25');
const RESALE_SHIPPING_BUFFER = Number.parseInt(process.env.PRICE_BOT_RESALE_SHIPPING_BUFFER || '25', 10);
const OPENBOX_RESALE_ALERTS = process.env.PRICE_BOT_OPENBOX_RESALE_ALERTS !== 'false';
const TOOL_RESALE_ALERTS = process.env.PRICE_BOT_TOOL_RESALE_ALERTS !== 'false';
const CAR_RESALE_ALERTS = process.env.PRICE_BOT_CAR_RESALE_ALERTS !== 'false';
const OPENBOX_RESALE_MIN_PROFIT = Number.parseInt(process.env.PRICE_BOT_OPENBOX_RESALE_MIN_PROFIT || '90', 10);
const OPENBOX_RESALE_MIN_MARGIN_PERCENT = Number.parseInt(process.env.PRICE_BOT_OPENBOX_RESALE_MIN_MARGIN_PERCENT || '28', 10);
const TOOL_RESALE_MIN_PROFIT = Number.parseInt(process.env.PRICE_BOT_TOOL_RESALE_MIN_PROFIT || '50', 10);
const TOOL_RESALE_MIN_MARGIN_PERCENT = Number.parseInt(process.env.PRICE_BOT_TOOL_RESALE_MIN_MARGIN_PERCENT || '22', 10);
const CAR_RESALE_MIN_PROFIT = Number.parseInt(process.env.PRICE_BOT_CAR_RESALE_MIN_PROFIT || '75', 10);
const CAR_RESALE_MIN_MARGIN_PERCENT = Number.parseInt(process.env.PRICE_BOT_CAR_RESALE_MIN_MARGIN_PERCENT || '30', 10);
const RESALE_MIN_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_RESALE_MIN_DISCOUNT || '35', 10);
const OPENBOX_RESALE_MIN_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_OPENBOX_RESALE_MIN_DISCOUNT || '35', 10);
const TOOL_RESALE_MIN_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_TOOL_RESALE_MIN_DISCOUNT || '35', 10);
const CAR_RESALE_MIN_DISCOUNT = Number.parseInt(process.env.PRICE_BOT_CAR_RESALE_MIN_DISCOUNT || '40', 10);
const BUY_SCORE_MIN = Number.parseInt(process.env.PRICE_BOT_BUY_SCORE_MIN || '70', 10);
const EBAY_COMPS_ENABLED = process.env.PRICE_BOT_EBAY_COMPS_ENABLED === 'true';
const EBAY_COMPS_REQUIRE = process.env.PRICE_BOT_EBAY_COMPS_REQUIRE !== 'false';
const EBAY_COMPS_MIN_COUNT = Number.parseInt(process.env.PRICE_BOT_EBAY_COMPS_MIN_COUNT || '3', 10);
const EBAY_COMPS_LIMIT = Number.parseInt(process.env.PRICE_BOT_EBAY_COMPS_LIMIT || '20', 10);
const EBAY_COMPS_MAX_AGE_DAYS = Number.parseInt(process.env.PRICE_BOT_EBAY_COMPS_MAX_AGE_DAYS || '90', 10);
const EBAY_MARKETPLACE_ID = process.env.EBAY_MARKETPLACE_ID || 'EBAY_US';
const EBAY_OAUTH_SCOPE =
  process.env.EBAY_OAUTH_SCOPE || 'https://api.ebay.com/oauth/api_scope/buy.marketplace.insights';
const READY_TO_BUY_SCORE = Number.parseInt(process.env.PRICE_BOT_READY_TO_BUY_SCORE || '85', 10);
const NEEDS_REVIEW_SCORE = Number.parseInt(process.env.PRICE_BOT_NEEDS_REVIEW_SCORE || '70', 10);
const MAX_READY_TO_BUY_PRICE = Number.parseInt(process.env.PRICE_BOT_MAX_READY_TO_BUY_PRICE || '750', 10);
const MAX_AUTO_BUY_PRICE = Number.parseInt(process.env.PRICE_BOT_MAX_AUTO_BUY_PRICE || '250', 10);
const MAX_DAILY_AUTO_BUY_SPEND = Number.parseInt(process.env.PRICE_BOT_MAX_DAILY_AUTO_BUY_SPEND || '500', 10);
const BUY_AUTOMATION_MODE = (process.env.PRICE_BOT_BUY_AUTOMATION_MODE || 'off') as AutomationMode;
const BUY_AUTOMATION_ENABLED = process.env.PRICE_BOT_BUY_AUTOMATION_ENABLED === 'true';
const DISCORD_READY_MENTION = process.env.PRICE_BOT_DISCORD_READY_MENTION || '';
const DISCORD_REVIEW_MENTION = process.env.PRICE_BOT_DISCORD_REVIEW_MENTION || '';
const DISCORD_HOT_MENTION = process.env.PRICE_BOT_DISCORD_HOT_MENTION || '';
const ALLOWED_AUTO_BUY_RETAILERS = (process.env.PRICE_BOT_AUTO_BUY_RETAILERS || '')
  .split(',')
  .map((retailer) => retailer.trim().toLowerCase())
  .filter(Boolean);
const USER_AGENT =
  process.env.PRICE_BOT_USER_AGENT ||
  'Mozilla/5.0 (compatible; PricehawkDiscordBot/0.1; +https://github.com/cld-maindev/pricehawk)';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_RELIABILITY_RULES: RetailerReliabilityRule[] = [
  { retailer: 'newegg', scoreAdjustment: 4, tags: ['known pc retailer'] },
  { retailer: 'dell', scoreAdjustment: 4, tags: ['manufacturer direct'] },
  { retailer: 'bestbuy', scoreAdjustment: 5, tags: ['store pickup friendly'] },
  { retailer: 'bestbuy-api', scoreAdjustment: 5, tags: ['api sourced'] },
  { retailer: 'microcenter', scoreAdjustment: 5, tags: ['local pickup friendly'] },
  { retailer: 'amazon', scoreAdjustment: -2, tags: ['condition variance'], riskFlags: ['seller-risk'] },
  { retailer: 'walmart', scoreAdjustment: -3, tags: ['marketplace variance'], riskFlags: ['seller-risk'] },
];
let retailerReliabilityRules = DEFAULT_RELIABILITY_RULES;

function normalizeRetailer(retailer: string) {
  return retailer.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

async function loadRetailerReliabilityRules() {
  try {
    const loaded = JSON.parse(await readFile(DEFAULT_RELIABILITY_FILE, 'utf8')) as RetailerReliabilityRule[];
    retailerReliabilityRules = loaded
      .filter((rule) => rule.retailer && Number.isFinite(rule.scoreAdjustment))
      .map((rule) => ({
        retailer: rule.retailer,
        scoreAdjustment: Math.max(-20, Math.min(20, Math.round(rule.scoreAdjustment))),
        tags: Array.isArray(rule.tags) ? rule.tags.slice(0, 6) : [],
        riskFlags: Array.isArray(rule.riskFlags) ? rule.riskFlags.slice(0, 6) : undefined,
      }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    retailerReliabilityRules = DEFAULT_RELIABILITY_RULES;
  }
}

function retailerReliability(product: Product): RetailerReliabilityRule {
  const normalized = normalizeRetailer(product.retailer);
  return (
    retailerReliabilityRules.find((rule) => normalized.includes(normalizeRetailer(rule.retailer))) ?? {
      retailer: product.retailer,
      scoreAdjustment: 0,
      tags: ['unrated retailer'],
    }
  );
}

function validateTargets(targets: TargetConfig[], source: string): TargetConfig[] {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error(`${source} must be a non-empty JSON array`);
  }

  for (const target of targets) {
    if (!target.retailer || !target.url) {
      throw new Error(`Each ${source} item needs retailer and url`);
    }

    if ((target.kind ?? 'html') === 'html' && target.selectors) {
      const { container, title, price, link } = target.selectors;
      if (!container || !title || !price || !link) {
        throw new Error(`Selector targets in ${source} need container, title, price, and link`);
      }
    }
  }

  return targets;
}

async function parseTargets(): Promise<TargetConfig[]> {
  const raw = process.env.PRICE_BOT_TARGETS;
  if (raw) return validateTargets(JSON.parse(raw) as TargetConfig[], 'PRICE_BOT_TARGETS');

  const targets: TargetConfig[] = [];

  try {
    const fileTargets = JSON.parse(await readFile(DEFAULT_TARGETS_FILE, 'utf8')) as TargetConfig[];
    targets.push(...validateTargets(fileTargets, DEFAULT_TARGETS_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  try {
    const fileFeeds = JSON.parse(await readFile(DEFAULT_FEEDS_FILE, 'utf8')) as TargetConfig[];
    targets.push(...validateTargets(fileFeeds, DEFAULT_FEEDS_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  try {
    const fileApis = JSON.parse(await readFile(DEFAULT_APIS_FILE, 'utf8')) as TargetConfig[];
    targets.push(...validateTargets(fileApis, DEFAULT_APIS_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  for (const source of [DEFAULT_OPENBOX_FILE, DEFAULT_TOOL_FILE, DEFAULT_CAR_FILE]) {
    try {
      const fileTargets = JSON.parse(await readFile(source, 'utf8')) as TargetConfig[];
      targets.push(...validateTargets(fileTargets, source));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  return targets.length > 0 ? targets : DEFAULT_TARGETS;
}

async function readJsonState(): Promise<State> {
  try {
    return JSON.parse(await readFile(STATE_FILE, 'utf8')) as State;
  } catch {
    return {};
  }
}

async function writeJsonState(state: State): Promise<void> {
  await mkdir(path.dirname(STATE_FILE), { recursive: true });
  await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

class JsonStore implements BotStore {
  private health = new Map<string, { failures: number; skipUntil?: number }>();
  private familyAlerts = new Map<string, number>();

  constructor(private state: State) {}

  getMemory(url: string): ProductMemory | undefined {
    const seen = this.state[url];
    return seen ? { ...seen, history: [seen.price].filter(Number.isFinite) } : undefined;
  }

  async markAlerted(product: Product): Promise<void> {
    const existing = this.state[product.url];
    this.state[product.url] = {
      title: product.title,
      price: product.price,
      originalPrice: product.originalPrice ?? existing?.originalPrice,
      alertedPrice: product.price,
      lastSeenAt: new Date().toISOString(),
    };
  }

  wasFamilyAlerted(familyKey: string, currentPrice: number): boolean {
    const alertedPrice = this.familyAlerts.get(familyKey);
    if (!alertedPrice) return false;
    return currentPrice >= alertedPrice * (1 - FAMILY_DEDUP_DROP_PERCENT / 100);
  }

  async recordAlertSnapshot(candidate: Candidate): Promise<void> {
    this.familyAlerts.set(candidate.familyKey, candidate.price);
  }

  shouldSkipTarget(key: string): boolean {
    const skipUntil = this.health.get(key)?.skipUntil;
    return Boolean(skipUntil && skipUntil > Date.now());
  }

  async recordTargetResult(key: string, _target: TargetConfig, productCount: number, error?: unknown): Promise<void> {
    const current = this.health.get(key) ?? { failures: 0 };
    const failed = Boolean(error) || productCount === 0;
    const failures = failed ? current.failures + 1 : 0;
    this.health.set(key, {
      failures,
      skipUntil: failures >= TARGET_FAILURE_SKIP_COUNT ? Date.now() + TARGET_SKIP_MINUTES * 60 * 1000 : undefined,
    });
  }

  async recordProducts(products: Product[]): Promise<void> {
    for (const product of products) {
      const existing = this.state[product.url];
      this.state[product.url] = {
        title: product.title,
        price: product.price,
        originalPrice: product.originalPrice ?? existing?.originalPrice,
        alertedPrice: existing?.alertedPrice,
        lastSeenAt: new Date().toISOString(),
      };
    }
  }

  async close(): Promise<void> {
    await writeJsonState(this.state);
  }
}

class SqliteStore implements BotStore {
  private db: any;

  constructor(db: any) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS products (
        url TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        retailer TEXT NOT NULL,
        category TEXT,
        image_url TEXT,
        last_price REAL NOT NULL,
        original_price REAL,
        alerted_price REAL,
        last_seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS price_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        price REAL NOT NULL,
        seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_price_history_url_seen ON price_history(url, seen_at DESC);
      CREATE TABLE IF NOT EXISTS target_health (
        target_key TEXT PRIMARY KEY,
        retailer TEXT NOT NULL,
        url TEXT NOT NULL,
        successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        last_product_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_checked_at TEXT,
        skip_until TEXT
      );
      CREATE TABLE IF NOT EXISTS alert_snapshots (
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
        sent_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alert_snapshots_family_sent ON alert_snapshots(family_key, sent_at DESC);
    `);
    this.ensureAlertSnapshotColumns();
  }

  private ensureAlertSnapshotColumns(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(alert_snapshots)').all() as Array<{ name: string }>).map((column) => column.name)
    );
    const migrations: Array<[string, string]> = [
      ['decision_label', 'TEXT'],
      ['estimated_resale_value', 'REAL'],
      ['estimated_profit', 'REAL'],
      ['estimated_margin', 'REAL'],
      ['buy_score', 'INTEGER'],
      ['decision_reason', 'TEXT'],
      ['evaluated_at', 'TEXT'],
      ['comp_confidence', 'TEXT'],
      ['comp_notes', 'TEXT'],
    ];

    for (const [name, type] of migrations) {
      if (!columns.has(name)) {
        this.db.exec(`ALTER TABLE alert_snapshots ADD COLUMN ${name} ${type}`);
      }
    }
  }

  getMemory(url: string): ProductMemory | undefined {
    const product = this.db.prepare('SELECT * FROM products WHERE url = ?').get(url);
    if (!product) return undefined;

    const rows = this.db
      .prepare('SELECT price FROM price_history WHERE url = ? ORDER BY seen_at DESC LIMIT ?')
      .all(url, HISTORY_LIMIT) as Array<{ price: number }>;

    return {
      title: product.title,
      price: Number(product.last_price),
      originalPrice: product.original_price === null ? undefined : Number(product.original_price),
      alertedPrice: product.alerted_price === null ? undefined : Number(product.alerted_price),
      lastSeenAt: product.last_seen_at,
      history: rows.map((row) => Number(row.price)).filter(Number.isFinite),
    };
  }

  async markAlerted(product: Product): Promise<void> {
    this.db.prepare('UPDATE products SET alerted_price = ? WHERE url = ?').run(product.price, product.url);
  }

  wasFamilyAlerted(familyKey: string, currentPrice: number): boolean {
    const row = this.db
      .prepare('SELECT price FROM alert_snapshots WHERE family_key = ? ORDER BY sent_at DESC LIMIT 1')
      .get(familyKey);
    if (!row) return false;
    return currentPrice >= Number(row.price) * (1 - FAMILY_DEDUP_DROP_PERCENT / 100);
  }

  async recordAlertSnapshot(candidate: Candidate): Promise<void> {
    const now = new Date().toISOString();
    const decisionLabel = alertDecisionLabel(candidate);
    this.db
      .prepare(
        `INSERT INTO alert_snapshots (
          url, family_key, title, retailer, category, price, original_price, discount_percentage,
          confidence, tier, anomaly_type, quality_reasons, image_url, sent_at,
          decision_label, estimated_resale_value, estimated_profit, estimated_margin,
          buy_score, decision_reason, evaluated_at, comp_confidence, comp_notes
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        candidate.url,
        candidate.familyKey,
        candidate.title,
        candidate.retailer,
        candidate.category ?? null,
        candidate.price,
        candidate.originalPrice ?? null,
        candidate.discountPercentage,
        candidate.confidence,
        candidate.tier,
        candidate.anomalyType,
        candidate.qualityReasons.join('; '),
        candidate.imageUrl ?? null,
        now,
        decisionLabel,
        candidate.resaleValue ?? null,
        candidate.resaleProfit ?? null,
        candidate.resaleMargin ?? null,
        candidate.buyScore ?? null,
        candidate.decisionReasons?.join('; ') ?? null,
        now,
        candidate.compConfidence ?? null,
        candidate.compNotes?.join('; ') ?? null
      );
  }

  shouldSkipTarget(key: string): boolean {
    const row = this.db.prepare('SELECT skip_until FROM target_health WHERE target_key = ?').get(key);
    if (!row?.skip_until) return false;
    return new Date(row.skip_until).getTime() > Date.now();
  }

  async recordTargetResult(key: string, target: TargetConfig, productCount: number, error?: unknown): Promise<void> {
    const now = new Date().toISOString();
    const failed = Boolean(error) || productCount === 0;
    const existing = this.db.prepare('SELECT failures FROM target_health WHERE target_key = ?').get(key);
    const failures = failed ? Number(existing?.failures ?? 0) + 1 : 0;
    const skipUntil =
      failures >= TARGET_FAILURE_SKIP_COUNT ? new Date(Date.now() + TARGET_SKIP_MINUTES * 60 * 1000).toISOString() : null;
    const errorMessage = error instanceof Error ? error.message : error ? String(error) : null;

    this.db
      .prepare(`
        INSERT INTO target_health (
          target_key, retailer, url, successes, failures, last_product_count, last_error, last_checked_at, skip_until
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_key) DO UPDATE SET
          retailer = excluded.retailer,
          url = excluded.url,
          successes = target_health.successes + excluded.successes,
          failures = excluded.failures,
          last_product_count = excluded.last_product_count,
          last_error = excluded.last_error,
          last_checked_at = excluded.last_checked_at,
          skip_until = excluded.skip_until
      `)
      .run(key, target.retailer, target.url, failed ? 0 : 1, failures, productCount, errorMessage, now, skipUntil);
  }

  async recordProducts(products: Product[]): Promise<void> {
    const now = new Date().toISOString();
    const upsert = this.db.prepare(`
      INSERT INTO products (url, title, retailer, category, image_url, last_price, original_price, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET
        title = excluded.title,
        retailer = excluded.retailer,
        category = excluded.category,
        image_url = COALESCE(excluded.image_url, products.image_url),
        last_price = excluded.last_price,
        original_price = COALESCE(excluded.original_price, products.original_price),
        last_seen_at = excluded.last_seen_at
    `);
    const insertHistory = this.db.prepare('INSERT INTO price_history (url, price, seen_at) VALUES (?, ?, ?)');

    this.db.exec('BEGIN');
    try {
      for (const product of products) {
        upsert.run(
          product.url,
          product.title,
          product.retailer,
          product.category ?? null,
          product.imageUrl ?? null,
          product.price,
          product.originalPrice ?? null,
          now
        );
        insertHistory.run(product.url, product.price, now);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

async function createStore(): Promise<BotStore> {
  if (USE_SQLITE) {
    try {
      await mkdir(path.dirname(SQLITE_FILE), { recursive: true });
      const sqlite = await import('node:sqlite');
      console.log(`state: sqlite ${SQLITE_FILE}`);
      return new SqliteStore(new sqlite.DatabaseSync(SQLITE_FILE));
    } catch (error) {
      console.error('sqlite unavailable, falling back to json state', error);
    }
  }

  console.log(`state: json ${STATE_FILE}`);
  return new JsonStore(await readJsonState());
}

function cleanText(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function parsePrice(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/,/g, '');
  const match = normalized.match(/\$\s*(\d+(?:\.\d{1,2})?)/) ?? normalized.match(/\b(\d+(?:\.\d{1,2})?)\b/);
  if (!match) return undefined;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function decodeEntities(value: string) {
  return value
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtml(value: string) {
  return cleanText(decodeEntities(value).replace(/<[^>]*>/g, ' '));
}

function extractTag(item: string, tag: string): string | undefined {
  const match = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? stripHtml(match[1]) : undefined;
}

function looksPcRelated(text: string) {
  return /\b(gpu|graphics|rtx|radeon|geforce|cpu|ryzen|intel|core i[3579]|motherboard|ssd|nvme|ddr[45]?|ram|monitor|oled|laptop|notebook|macbook|ipad|apple|desktop|gaming pc|prebuilt|psu|power supply|case|cooler|keyboard|mouse|pc)\b/i.test(text);
}

function targetLane(target: TargetConfig): ResaleLane | undefined {
  if (target.lane) return target.lane;
  const text = `${target.category ?? ''} ${target.retailer} ${target.url}`.toLowerCase();
  if (/\b(openbox|open-box|open box|warehouse)\b/.test(text)) return 'openbox';
  if (/\b(tool|tools|milwaukee|dewalt|makita|ryobi|ridgid|bosch)\b/.test(text)) return 'tool';
  if (/\b(car|auto|automotive|detailing|obd|scanner|dashcam|dash cam|radar)\b/.test(text)) return 'car';
  return undefined;
}

function looksTargetRelevant(text: string, target: TargetConfig) {
  const lane = targetLane(target);
  if (lane === 'tool') {
    return /\b(tool|tools|milwaukee|dewalt|makita|ryobi|ridgid|bosch|battery|charger|drill|impact|saw|grinder|pressure washer|combo kit|scanner|diagnostic)\b/i.test(
      text
    );
  }
  if (lane === 'car') {
    return /\b(car|auto|automotive|detailing|polisher|dash cam|dashcam|radar detector|uniden|escort|maxcam|jump starter|jump pack|obd|scanner|tuner|accessport|exhaust|coilover|wheel|tire|rack|hitch|bed cover)\b/i.test(
      text
    );
  }
  if (lane === 'openbox') {
    return looksPcRelated(text) || /\b(open box|open-box|warehouse|clearance|monitor|laptop|desktop|gpu|ssd|cpu)\b/i.test(text);
  }
  return looksPcRelated(text);
}

function absoluteUrl(url: string, base: string) {
  try {
    return new URL(url, base).toString();
  } catch {
    return base;
  }
}

function targetKey(target: TargetConfig) {
  return `${target.retailer}:${target.url}`;
}

function parseFeedProducts(xml: string, target: TargetConfig): Product[] {
  const itemMatches = [...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)].map((match) => match[0]);
  const entryMatches = [...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)].map((match) => match[0]);
  const items = [...itemMatches, ...entryMatches];

  return dedupeProducts(
    items
      .map((item): Product | undefined => {
        const title = extractTag(item, 'title');
        const link =
          extractTag(item, 'link') ||
          item.match(/<link[^>]*href=["']([^"']+)["'][^>]*>/i)?.[1] ||
          extractTag(item, 'guid');
        const description = extractTag(item, 'description') || extractTag(item, 'summary') || '';
        const text = `${title ?? ''} ${description}`;
        const price = parsePrice(text);

        if (!title || !link || !price || !looksTargetRelevant(text, target)) return undefined;

        return {
          title,
          price,
          retailer: target.retailer,
          category: target.category ?? 'pc-deals-feed',
          url: absoluteUrl(link, target.url),
          stockStatus: 'unknown',
          scrapedAt: new Date(),
          description,
        };
      })
      .filter((product): product is Product => Boolean(product))
  );
}

async function fetchBestBuyProducts(target: TargetConfig): Promise<Product[]> {
  const apiKey = process.env.BESTBUY_API_KEY;
  if (!apiKey) {
    console.log(`${target.retailer}: skipped Best Buy API target, BESTBUY_API_KEY not set`);
    return [];
  }

  const url = new URL(target.url);
  url.searchParams.set('apiKey', apiKey);
  url.searchParams.set('format', 'json');

  const response = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`${target.retailer} returned ${response.status}`);
  }

  const data = (await response.json()) as {
    products?: Array<{
      name?: string;
      salePrice?: number;
      regularPrice?: number;
      url?: string;
      image?: string;
      categoryPath?: Array<{ name?: string }>;
      onlineAvailability?: boolean;
    }>;
  };

  return dedupeProducts(
    (data.products ?? [])
      .map((item): Product | undefined => {
        if (!item.name || !item.salePrice || !item.url) return undefined;
        return {
          title: item.name,
          price: item.salePrice,
          originalPrice: item.regularPrice,
          retailer: target.retailer,
          category: target.category ?? item.categoryPath?.at(-1)?.name,
          url: item.url,
          imageUrl: item.image,
          stockStatus: item.onlineAvailability === false ? 'out_of_stock' : 'unknown',
          scrapedAt: new Date(),
        };
      })
      .filter((product): product is Product => Boolean(product))
  );
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function getJsonString(value: unknown): string | undefined {
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) return getJsonString(value[0]);
  if (value && typeof value === 'object' && 'url' in value) {
    return getJsonString((value as { url?: unknown }).url);
  }
  return undefined;
}

function getJsonPrice(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value === 'string') return parsePrice(value);
  return undefined;
}

function flattenJsonLd(node: unknown): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap(flattenJsonLd);
  if (!node || typeof node !== 'object') return [];

  const record = node as Record<string, unknown>;
  return [record, ...flattenJsonLd(record['@graph'])];
}

function isProductJsonLd(record: Record<string, unknown>) {
  const types = asArray(record['@type']).map((type) => String(type).toLowerCase());
  return types.includes('product');
}

function extractJsonLdProducts($: cheerio.CheerioAPI, target: TargetConfig): Product[] {
  const products: Product[] = [];

  $('script[type="application/ld+json"]').each((_, element) => {
    try {
      const json = JSON.parse($(element).contents().text());
      for (const record of flattenJsonLd(json).filter(isProductJsonLd)) {
        const offers = asArray(record.offers as Record<string, unknown> | Record<string, unknown>[] | undefined);
        const offer = offers.find(Boolean);
        const title = getJsonString(record.name);
        const price = getJsonPrice(offer?.price);
        const productUrl = getJsonString(record.url) || getJsonString(offer?.url);

        if (!title || !price || !productUrl) continue;

        products.push({
          title,
          price,
          retailer: target.retailer,
          category: target.category,
          url: absoluteUrl(productUrl, target.url),
          imageUrl: getJsonString(record.image),
          stockStatus: 'unknown',
          scrapedAt: new Date(),
        });
      }
    } catch {
      // Ignore invalid JSON-LD blocks.
    }
  });

  return products;
}

function dedupeProducts(products: Product[]): Product[] {
  const seen = new Map<string, Product>();

  for (const product of products) {
    const key = product.url || `${product.retailer}:${product.title}:${product.price}`;
    if (!seen.has(key)) seen.set(key, product);
  }

  return Array.from(seen.values());
}

function parseNeweggProducts($: cheerio.CheerioAPI, target: TargetConfig): Product[] {
  const products: Product[] = [];

  $('.item-cell, .item-container').each((_, element) => {
    const card = $(element);
    const linkEl = card.find('.item-title').first();
    const title = cleanText(linkEl.text());
    const priceText = cleanText(card.find('.price-current').first().text());
    const price = parsePrice(priceText);
    const href = linkEl.attr('href');

    if (!title || !price || !href) return;

    products.push({
      title,
      price,
      originalPrice: parsePrice(card.find('.price-was').first().text()),
      retailer: target.retailer,
      category: target.category,
      url: absoluteUrl(href, target.url),
      imageUrl: card.find('.item-img img').first().attr('src') || card.find('.item-img img').first().attr('data-src'),
      stockStatus: 'unknown',
      scrapedAt: new Date(),
    });
  });

  return products;
}

function parseProductsFromHtml(html: string, target: TargetConfig): Product[] {
  const $ = cheerio.load(html);
  const products: Product[] = [];

  if (target.adapter === 'newegg' || target.retailer === 'newegg') {
    products.push(...parseNeweggProducts($, target));
  }

  if (target.selectors) {
    const { selectors } = target;

    $(selectors.container).each((_, element) => {
      const card = $(element);
      const title = cleanText(card.find(selectors.title).first().text());
      const price = parsePrice(card.find(selectors.price).first().text());
      const href = card.find(selectors.link).first().attr('href');

      if (!title || !price || !href) return;

      const originalPrice = selectors.originalPrice ? parsePrice(card.find(selectors.originalPrice).first().text()) : undefined;
      const imageUrl = selectors.image
        ? card.find(selectors.image).first().attr('src') || card.find(selectors.image).first().attr('data-src')
        : undefined;

      products.push({
        title,
        price,
        originalPrice,
        retailer: target.retailer,
        category: target.category,
        url: absoluteUrl(href, target.url),
        imageUrl: imageUrl ? absoluteUrl(imageUrl, target.url) : undefined,
        stockStatus: 'unknown',
        scrapedAt: new Date(),
      });
    });
  }

  return dedupeProducts([...products, ...extractJsonLdProducts($, target)]);
}

async function fetchStaticHtml(target: TargetConfig): Promise<string> {
  const response = await fetch(target.url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`${target.retailer} returned ${response.status}`);
  }

  return response.text();
}

function briefError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.split('\n')[0] || error.name;
  }

  return String(error);
}

async function createBrowser(): Promise<Browser> {
  const { chromium } = await import('playwright');
  return chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage', '--no-sandbox'],
  });
}

async function fetchRenderedHtml(target: TargetConfig): Promise<string> {
  const activeBrowser = await createBrowser();
  const page = await activeBrowser.newPage({
    userAgent: USER_AGENT,
    viewport: { width: 1366, height: 900 },
  });

  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', {
        get: () => undefined,
      });
    });

    await page.goto(target.url, {
      waitUntil: 'domcontentloaded',
      timeout: PLAYWRIGHT_TIMEOUT_MS,
    });

    if (target.selectors?.container) {
      await page.waitForSelector(target.selectors.container, {
        timeout: Math.min(PLAYWRIGHT_TIMEOUT_MS, 10000),
      }).catch(() => undefined);
    }

    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
    return page.content();
  } finally {
    await page.close().catch(() => undefined);
    await activeBrowser.close().catch(() => undefined);
  }
}

async function fetchProducts(target: TargetConfig): Promise<Product[]> {
  if ((target.kind ?? 'html') === 'api' && target.adapter === 'bestbuy') {
    return fetchBestBuyProducts(target);
  }

  if ((target.kind ?? 'html') === 'feed') {
    const xml = await fetchStaticHtml(target);
    return parseFeedProducts(xml, target);
  }

  try {
    const html = await fetchStaticHtml(target);
    const products = parseProductsFromHtml(html, target);
    if (products.length > 0 || !PLAYWRIGHT_FALLBACK) return products;

    console.log(`${target.retailer}: static scrape found 0, trying playwright`);
  } catch (error) {
    if (!PLAYWRIGHT_FALLBACK) throw error;
    console.warn(`${target.retailer}: static scrape failed, trying playwright (${briefError(error)})`);
  }

  try {
    const renderedHtml = await fetchRenderedHtml(target);
    return parseProductsFromHtml(renderedHtml, target);
  } catch (error) {
    console.warn(`${target.retailer}: playwright scrape failed (${briefError(error)})`);
    return [];
  }
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function productSignature(product: Product) {
  const terms = product.title
    .toLowerCase()
    .replace(/\b(\d+)\s*(gb|tb|hz|inch|in)\b/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((term) => term.length > 2 && !['with', 'for', 'and', 'the', 'gaming', 'desktop', 'laptop'].includes(term));

  return terms.slice(0, 8).join(' ');
}

function productFamilyKey(product: Product) {
  return productSignature(product)
    .split(' ')
    .filter((term) => !['sale', 'deal', 'combo', 'bundle', 'free', 'shipping'].includes(term))
    .slice(0, 6)
    .join(' ');
}

let ebayTokenCache: { token: string; expiresAt: number } | undefined;
let ebayCompsUnavailable = false;

function ebayCompsConfigured() {
  return Boolean(process.env.EBAY_ACCESS_TOKEN || (process.env.EBAY_CLIENT_ID && process.env.EBAY_CLIENT_SECRET));
}

async function getEbayAccessToken(): Promise<string | undefined> {
  if (process.env.EBAY_ACCESS_TOKEN) return process.env.EBAY_ACCESS_TOKEN;
  if (!process.env.EBAY_CLIENT_ID || !process.env.EBAY_CLIENT_SECRET) return undefined;
  if (ebayTokenCache && ebayTokenCache.expiresAt > Date.now() + 60_000) return ebayTokenCache.token;

  const credentials = Buffer.from(`${process.env.EBAY_CLIENT_ID}:${process.env.EBAY_CLIENT_SECRET}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: EBAY_OAUTH_SCOPE,
  });
  const response = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`eBay OAuth returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }

  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error('eBay OAuth response did not include access_token');
  ebayTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(300, data.expires_in ?? 7200) * 1000,
  };
  return ebayTokenCache.token;
}

function buildEbayCompQuery(product: Product) {
  const text = productSignature(product)
    .split(' ')
    .filter(
      (term) =>
        ![
          'windows',
          'home',
          'with',
          'combo',
          'bundle',
          'black',
          'white',
          'sale',
          'deal',
          'free',
          'shipping',
        ].includes(term)
    )
    .slice(0, 7)
    .join(' ');
  return text.slice(0, 100);
}

function jsonPrice(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (value && typeof value === 'object' && 'value' in value) {
    return jsonPrice((value as { value?: unknown }).value);
  }
  return undefined;
}

function itemSoldAt(item: Record<string, unknown>): string | undefined {
  for (const key of ['lastSoldDate', 'itemEndDate', 'dateSold', 'soldDate']) {
    const value = item[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

async function fetchEbaySoldComps(product: Product): Promise<EbayCompSummary | undefined> {
  if (!EBAY_COMPS_ENABLED || ebayCompsUnavailable || !ebayCompsConfigured()) return undefined;

  const token = await getEbayAccessToken();
  if (!token) return undefined;

  const query = buildEbayCompQuery(product);
  if (!query) return undefined;

  const url = new URL('https://api.ebay.com/buy/marketplace_insights/v1_beta/item_sales/search');
  url.searchParams.set('q', query);
  url.searchParams.set('limit', String(Math.max(1, Math.min(EBAY_COMPS_LIMIT, 50))));
  url.searchParams.set('filter', `priceCurrency:USD,soldDate:[${new Date(Date.now() - EBAY_COMPS_MAX_AGE_DAYS * 86400_000).toISOString()}..]`);

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': EBAY_MARKETPLACE_ID,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (response.status === 401 || response.status === 403 || response.status === 404) {
    ebayCompsUnavailable = true;
    console.error(`eBay sold comps unavailable (${response.status}); continuing without comp gating`);
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`eBay sold comps returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }

  const data = (await response.json()) as { itemSales?: Array<Record<string, unknown>>; itemSummaries?: Array<Record<string, unknown>> };
  const items = data.itemSales ?? data.itemSummaries ?? [];
  const prices = items
    .map((item) => jsonPrice(item.price ?? item.itemPrice ?? item.soldPrice))
    .filter((price): price is number => typeof price === 'number' && Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  if (prices.length < EBAY_COMPS_MIN_COUNT) return undefined;

  const soldDates = items.map(itemSoldAt).filter((value): value is string => Boolean(value)).sort();
  return {
    source: 'ebay-sold',
    query,
    count: prices.length,
    median: median(prices) ?? prices[Math.floor(prices.length / 2)],
    low: prices[0],
    high: prices[prices.length - 1],
    newestSoldAt: soldDates.at(-1),
  };
}

function qualityIssues(product: Product): string[] {
  const text = `${product.title} ${product.description ?? ''}`.toLowerCase();
  const title = product.title.toLowerCase();
  const issues: string[] = [];
  const condition = conditionProfile(product);

  issues.push(...condition.allowed.map((issue) => `condition:${issue}`));
  issues.push(...condition.rejected.map((issue) => `reject:${issue}`));
  if (/\b(extra|get|save)\s+\$?\d+(?:\.\d{2})?\s+off\b/.test(title) || /\b(coupon|promo code|discount code)\b/.test(title)) {
    issues.push('promo-only');
  }
  if (/\b(after rebate|mail[- ]in rebate|mir\b|rebate card|gift card)\b/.test(text)) {
    issues.push('rebate');
  }
  if (/\b(coupon|promo code|with code|clip coupon)\b/.test(text)) {
    issues.push('coupon');
  }
  if (/\b(marketplace|sold by|third[- ]party|seller refurbished)\b/.test(text)) {
    issues.push('marketplace');
  }
  if (/\b(out of stock|backorder|backordered|sold out|unavailable)\b/.test(text)) {
    issues.push('stock');
  }
  if (!Number.isFinite(product.price) || product.price < 5) {
    issues.push('bad-price');
  }
  if (product.price > maxSanePrice(product)) {
    issues.push('price-too-high');
  }
  if (product.originalPrice && product.originalPrice > maxSanePrice(product) * 1.5) {
    issues.push('bad-original-price');
  }

  return issues;
}

function conditionProfile(product: Product): ConditionProfile {
  const text = `${product.category ?? ''} ${product.title} ${product.description ?? ''}`.toLowerCase();
  const allowed: string[] = [];
  const rejected: string[] = [];

  if (/\b(new open box|open[- ]box new)\b/.test(text)) allowed.push('new-open-box');
  else if (/\b(open box|open-box)\b/.test(text)) allowed.push('open-box');
  if (/\b(certified open box|certified open-box|geek squad certified)\b/.test(text)) allowed.push('certified-open-box');
  if (/\b(excellent condition|condition: excellent|open box excellent|excellent)\b/.test(text)) allowed.push('excellent');
  if (/\b(clearance|closeout|liquidation)\b/.test(text)) allowed.push('clearance');

  if (/\b(for parts|parts only|parts\/repair|not working)\b/.test(text)) rejected.push('for-parts');
  if (/\b(as[- ]is|untested|damaged|broken|defective|missing|incomplete)\b/.test(text)) rejected.push('bad-condition');
  if (/\b(seller refurbished|refurbished by seller)\b/.test(text)) rejected.push('seller-refurbished');
  if (/\b(refurbished|renewed|recertified|pre-owned|preowned|used)\b/.test(text)) rejected.push('used-refurbished');

  return {
    allowed: Array.from(new Set(allowed)),
    rejected: Array.from(new Set(rejected)),
  };
}

function conditionSummary(profile: ConditionProfile) {
  const allowed = profile.allowed.length > 0 ? profile.allowed.join(', ') : 'new/sealed assumed';
  const rejected = profile.rejected.length > 0 ? `; rejected: ${profile.rejected.join(', ')}` : '';
  return `${allowed}${rejected}`;
}

function isHardFiltered(issues: string[], product: Product, lane?: ResaleLane) {
  const condition = conditionProfile(product);
  if (condition.rejected.length > 0) return true;
  if (condition.allowed.length > 0 && lane !== 'openbox') return true;

  return issues.some((issue) =>
    ['marketplace', 'stock', 'bad-price', 'price-too-high', 'bad-original-price', 'promo-only'].includes(issue)
  );
}

function maxSanePrice(product: Product) {
  const text = `${product.category ?? ''} ${product.title}`.toLowerCase();

  if (/\b(ssd|ram|memory|psu|power supply|cooler|keyboard|mouse)\b/.test(text)) return 1500;
  if (/\b(monitor|display)\b/.test(text)) return 3000;
  if (/\b(gpu|graphics|rtx|radeon|geforce)\b/.test(text)) return 4000;
  if (/\b(cpu|processor|ryzen|intel)\b/.test(text)) return 2500;
  if (/\b(laptop|notebook|desktop|gaming pc|prebuilt|computer)\b/.test(text)) return 8000;

  return DEFAULT_MAX_SANE_PRICE;
}

function categoryMinimumDiscount(product: Product) {
  const text = `${product.category ?? ''} ${product.title}`.toLowerCase();

  if (/\b(laptop|notebook|macbook|ipad|desktop|gaming pc|prebuilt|computer|monitor|oled|display)\b/.test(text)) {
    return Math.max(MIN_ALERT_DISCOUNT, MIN_WATCH_DISCOUNT);
  }
  if (/\b(gpu|graphics|rtx|radeon|geforce|cpu|processor|ryzen|intel|motherboard|ssd|ram|memory|psu)\b/.test(text)) {
    return MIN_ALERT_DISCOUNT;
  }

  return Math.max(MIN_ALERT_DISCOUNT, MIN_WATCH_DISCOUNT);
}

function classifyResaleLane(product: Product): ResaleLane | undefined {
  const text = `${product.category ?? ''} ${product.title}`.toLowerCase();
  const condition = conditionProfile(product);

  if (
    /\b(car|auto|automotive|detailing|polisher|dash cam|dashcam|radar detector|uniden|escort|maxcam|jump starter|jump pack|obd|scanner|tuner|accessport|exhaust|coilover|wheels|tires|rack|hitch|bed cover)\b/.test(
      text
    )
  ) {
    return 'car';
  }
  if (
    /\b(tool|tools|milwaukee|dewalt|makita|ryobi|ridgid|bosch|battery|charger|drill|impact|saw|grinder|pressure washer|scanner|diagnostic)\b/.test(
      text
    )
  ) {
    return 'tool';
  }
  if (condition.allowed.length > 0) return 'openbox';
  if (
    /\b(gpu|graphics|rtx|radeon|geforce|cpu|processor|ryzen|intel|ssd|nvme|ram|memory|monitor|oled|display|laptop|notebook|macbook|ipad|apple|desktop|gaming pc|prebuilt|console|playstation|xbox|switch|router|mesh|mini pc|nuc)\b/.test(
      text
    )
  ) {
    return 'pc';
  }

  return undefined;
}

function laneEnabled(lane: ResaleLane) {
  if (!RESALE_ALERTS) return false;
  if (lane === 'openbox') return OPENBOX_RESALE_ALERTS;
  if (lane === 'tool') return TOOL_RESALE_ALERTS;
  if (lane === 'car') return CAR_RESALE_ALERTS;
  return true;
}

function laneFloors(lane: ResaleLane) {
  if (lane === 'openbox') {
    return {
      minProfit: OPENBOX_RESALE_MIN_PROFIT,
      minMargin: OPENBOX_RESALE_MIN_MARGIN_PERCENT,
      minDiscount: OPENBOX_RESALE_MIN_DISCOUNT,
    };
  }
  if (lane === 'tool') {
    return {
      minProfit: TOOL_RESALE_MIN_PROFIT,
      minMargin: TOOL_RESALE_MIN_MARGIN_PERCENT,
      minDiscount: TOOL_RESALE_MIN_DISCOUNT,
    };
  }
  if (lane === 'car') {
    return {
      minProfit: CAR_RESALE_MIN_PROFIT,
      minMargin: CAR_RESALE_MIN_MARGIN_PERCENT,
      minDiscount: CAR_RESALE_MIN_DISCOUNT,
    };
  }
  return { minProfit: RESALE_MIN_PROFIT, minMargin: RESALE_MIN_MARGIN_PERCENT, minDiscount: RESALE_MIN_DISCOUNT };
}

function isLocalOnlyProduct(product: Product, lane: ResaleLane) {
  const text = `${product.category ?? ''} ${product.title}`.toLowerCase();
  if (lane === 'car' && /\b(bed cover|rack|hitch|wheel|wheels|tire|tires|exhaust|coilover)\b/.test(text)) return true;
  return /\b(oled monitor|monitor|display|desktop|gaming pc|prebuilt|chair|rack|hitch|bed cover)\b/.test(text);
}

function isStorePickupOnly(product: Product) {
  const text = `${product.retailer} ${product.category ?? ''} ${product.title} ${product.description ?? ''}`.toLowerCase();
  return /\b(store pickup|pickup only|in store only|in-store only|open box|open-box|microcenter|micro center|bestbuy|best buy)\b/.test(
    text
  );
}

function toolKitBreakoutValue(product: Product, anchorValue: number) {
  const text = `${product.category ?? ''} ${product.title}`.toLowerCase();
  if (!/\b(combo|kit|bundle)\b/.test(text)) return undefined;
  if (!/\b(milwaukee|dewalt|makita|ryobi|ridgid|bosch|tool|drill|impact|battery|charger)\b/.test(text)) return undefined;

  let value = anchorValue;
  const batteryMatches = text.match(/\b(\d+)\s*(?:x|pack)?\s*(?:ah)?\s*batter(?:y|ies)\b/);
  const batteryCount = batteryMatches ? Number.parseInt(batteryMatches[1], 10) : /\bbatter(?:y|ies)\b/.test(text) ? 1 : 0;
  if (batteryCount > 0) value += batteryCount * 45;
  if (/\bcharger\b/.test(text)) value += 25;
  if (/\b(drill|impact|driver|saw|grinder|oscillating|multi[- ]tool)\b/.test(text)) value += 45;
  if (/\bcase|bag\b/.test(text)) value += 15;

  return value > anchorValue ? value : undefined;
}

function riskFlagsFor(product: Product, lane: ResaleLane, condition: ConditionProfile, path: ResalePath) {
  const text = `${product.category ?? ''} ${product.title} ${product.description ?? ''}`.toLowerCase();
  const flags: string[] = [];

  if (condition.allowed.length > 0) flags.push('condition-risk');
  if (path === 'shipped') flags.push('shipping-risk');
  if (isLocalOnlyProduct(product, lane)) flags.push('local-only');
  if (isStorePickupOnly(product)) flags.push('store-pickup-only');
  if (lane === 'car') flags.push('fitment/liquidity-risk');
  if (/\b(rebate|coupon|promo code|gift card)\b/.test(text)) flags.push('promo-risk');
  if (/\b(marketplace|sold by|third-party|third party)\b/.test(text)) flags.push('seller-risk');
  flags.push(...(retailerReliability(product).riskFlags ?? []));

  return Array.from(new Set(flags));
}

function tierForLane(lane: ResaleLane): AlertTier {
  if (lane === 'openbox') return 'OPENBOX_RESALE';
  if (lane === 'tool') return 'TOOL_RESALE';
  if (lane === 'car') return 'CAR_RESALE';
  return 'RESALE';
}

function scoreResalePath(product: Product, resaleValue: number, lane: ResaleLane, path: ResalePath) {
  const feePercent = path === 'local' ? RESALE_LOCAL_FEE_PERCENT : RESALE_FEE_PERCENT;
  const shippingBuffer = path === 'local' ? 0 : RESALE_SHIPPING_BUFFER;
  const buyCost = product.price * (1 + RESALE_TAX_PERCENT / 100);
  const feeCost = resaleValue * (feePercent / 100);
  const profit = resaleValue - feeCost - shippingBuffer - buyCost;
  const margin = product.price > 0 ? (profit / product.price) * 100 : 0;
  const floors = laneFloors(lane);

  if (profit < floors.minProfit || margin < floors.minMargin) return undefined;

  return {
    path,
    resaleProfit: profit,
    resaleMargin: margin,
  };
}

function estimateFromResaleValue(
  product: Product,
  lane: ResaleLane,
  resaleValue: number,
  condition: ConditionProfile
): ResaleEstimate | undefined {
  const floors = laneFloors(lane);
  const discountPercentage = resaleValue > product.price ? ((resaleValue - product.price) / resaleValue) * 100 : 0;
  if (discountPercentage < floors.minDiscount) return undefined;

  const kitBreakoutValue = lane === 'tool' ? toolKitBreakoutValue(product, resaleValue) : undefined;
  const effectiveResaleValue = kitBreakoutValue && kitBreakoutValue > resaleValue ? kitBreakoutValue : resaleValue;
  const localOnly = isLocalOnlyProduct(product, lane);
  const storePickupOnly = isStorePickupOnly(product);
  const paths = [
    scoreResalePath(product, effectiveResaleValue, lane, 'local'),
    localOnly || storePickupOnly ? undefined : scoreResalePath(product, effectiveResaleValue, lane, 'shipped'),
  ].filter((path): path is { path: ResalePath; resaleProfit: number; resaleMargin: number } => Boolean(path));
  paths.sort((a, b) => b.resaleProfit - a.resaleProfit);
  const best = paths[0];
  if (!best) return undefined;

  const confidence = Math.min(95, Math.round(60 + best.resaleMargin / 2 + Math.min(best.resaleProfit, 200) / 20));

  return {
    lane,
    path: best.path,
    resaleValue: effectiveResaleValue,
    resaleProfit: best.resaleProfit,
    resaleMargin: best.resaleMargin,
    resaleConfidence: confidence,
    condition,
    localOnly,
    storePickupOnly,
    kitBreakoutValue,
    riskTier: 'normal',
    riskFlags: riskFlagsFor(product, lane, condition, best.path),
  };
}

function estimateResale(product: Product, originalPrice?: number, peerMedian?: number): ResaleEstimate | undefined {
  const lane = classifyResaleLane(product);
  if (!lane || !laneEnabled(lane)) return undefined;

  const condition = conditionProfile(product);
  if (condition.rejected.length > 0) return undefined;
  if (lane === 'openbox' && condition.allowed.length === 0) return undefined;
  if (lane !== 'openbox' && condition.allowed.length > 0) return undefined;

  const anchors: number[] = [];
  if (typeof originalPrice === 'number' && Number.isFinite(originalPrice) && originalPrice > product.price) {
    anchors.push(originalPrice);
  }
  if (typeof peerMedian === 'number' && Number.isFinite(peerMedian) && peerMedian > product.price) {
    anchors.push(peerMedian);
  }
  anchors.sort((a, b) => a - b);
  if (anchors.length === 0) return undefined;

  return estimateFromResaleValue(product, lane, anchors[0], condition);
}

async function refineResaleWithEbayComps(product: Product, estimate: ResaleEstimate): Promise<{
  estimate: ResaleEstimate;
  comps?: EbayCompSummary;
} | undefined> {
  if (!EBAY_COMPS_ENABLED || !ebayCompsConfigured() || ebayCompsUnavailable) return { estimate };

  const comps = await fetchEbaySoldComps(product).catch((error) => {
    console.error('eBay sold comps failed; continuing without comp gating', error);
    return undefined;
  });
  if (!comps) return EBAY_COMPS_REQUIRE && !ebayCompsUnavailable ? undefined : { estimate };

  const refined = estimateFromResaleValue(product, estimate.lane, comps.median, estimate.condition);
  if (!refined) return undefined;
  return { estimate: refined, comps };
}

function buyScore(product: Product, estimate: ResaleEstimate, comps?: EbayCompSummary) {
  const floors = laneFloors(estimate.lane);
  const discountPercentage = ((estimate.resaleValue - product.price) / estimate.resaleValue) * 100;
  const reasons: string[] = [];
  let score = 35;
  const reliability = retailerReliability(product);

  const profitRatio = estimate.resaleProfit / Math.max(floors.minProfit, 1);
  const marginRatio = estimate.resaleMargin / Math.max(floors.minMargin, 1);
  const discountRatio = discountPercentage / Math.max(floors.minDiscount, 1);
  score += Math.min(25, Math.round(profitRatio * 12));
  score += Math.min(20, Math.round(marginRatio * 10));
  score += Math.min(10, Math.round(discountRatio * 6));

  if (comps) {
    score += Math.min(15, 6 + comps.count);
    reasons.push(`${comps.count} eBay sold comps`);
  } else {
    score -= EBAY_COMPS_ENABLED && ebayCompsConfigured() ? 8 : 4;
    reasons.push('estimate-only');
  }

  if (estimate.path === 'local') {
    score += 5;
    reasons.push('local-first');
  } else {
    reasons.push('shipped fallback');
  }
  if (estimate.localOnly) {
    score += estimate.path === 'local' ? 3 : -8;
    reasons.push('local-only');
  }
  if (estimate.storePickupOnly) {
    score += 2;
    reasons.push('store-pickup-only');
  }
  if (estimate.kitBreakoutValue) {
    score += 8;
    reasons.push(`kit breakout est $${estimate.kitBreakoutValue.toFixed(0)}`);
  }
  if (estimate.condition.allowed.length > 0) {
    score -= estimate.lane === 'openbox' ? 4 : 10;
    reasons.push(`condition:${estimate.condition.allowed.join('/')}`);
  }
  if (estimate.lane === 'car') {
    score -= 4;
    reasons.push('car liquidity risk');
  }
  if (estimate.lane === 'tool') reasons.push('tool liquidity');
  if (estimate.resaleProfit >= floors.minProfit * 2) reasons.push('strong profit');
  if (estimate.resaleMargin >= floors.minMargin * 1.5) reasons.push('strong margin');
  score += reliability.scoreAdjustment;
  reasons.push(...reliability.tags.map((tag) => `retailer:${tag}`));
  if (reliability.scoreAdjustment !== 0) reasons.push(`retailer score ${reliability.scoreAdjustment > 0 ? '+' : ''}${reliability.scoreAdjustment}`);

  return {
    score: Math.max(0, Math.min(100, score)),
    reasons,
  };
}

function compConfidenceFor(product: Product, estimate: ResaleEstimate, comps?: EbayCompSummary): {
  confidence: CompConfidence;
  notes: string[];
} {
  const notes: string[] = [];
  if (!comps) {
    notes.push(EBAY_COMPS_ENABLED && ebayCompsConfigured() ? 'sold comps unavailable' : 'estimate-only');
    return { confidence: 'none', notes };
  }

  const spread = comps.median > 0 ? (comps.high - comps.low) / comps.median : 1;
  const priceToMedian = comps.median > 0 ? product.price / comps.median : 1;
  const profitToPrice = estimate.resaleProfit / Math.max(product.price, 1);
  let points = 0;

  if (comps.count >= 10) points += 3;
  else if (comps.count >= 6) points += 2;
  else if (comps.count >= EBAY_COMPS_MIN_COUNT) points += 1;

  if (spread <= 0.35) points += 2;
  else if (spread <= 0.6) points += 1;
  else points -= 1;

  if (priceToMedian <= 0.65) points += 2;
  else if (priceToMedian <= 0.8) points += 1;

  if (profitToPrice >= 0.35) points += 1;
  if (estimate.path === 'local') points += 1;
  if (estimate.riskFlags.some((flag) => ['seller-risk', 'promo-risk', 'fitment/liquidity-risk'].includes(flag))) points -= 1;

  notes.push(`${comps.count} sold comps`);
  notes.push(`spread ${Math.round(spread * 100)}%`);
  notes.push(`buy ${Math.round(priceToMedian * 100)}% of median`);

  if (points >= 7) return { confidence: 'strong', notes };
  if (points >= 4) return { confidence: 'fair', notes };
  return { confidence: 'weak', notes };
}

function applyCompConfidenceToScore(score: { score: number; reasons: string[] }, compConfidence: CompConfidence) {
  const adjustments: Record<CompConfidence, number> = {
    none: -6,
    weak: -8,
    fair: 0,
    strong: 6,
  };
  const nextScore = Math.max(0, Math.min(100, score.score + adjustments[compConfidence]));
  return {
    score: nextScore,
    reasons: [...score.reasons, `comp confidence:${compConfidence}`],
  };
}

function buyDecision(product: Product, estimate: ResaleEstimate, score: number): {
  decision: BuyDecision;
  automationMode: AutomationMode;
  reasons: string[];
} {
  const reasons: string[] = [];
  const retailer = product.retailer.toLowerCase();
  const trustedRetailer = ALLOWED_AUTO_BUY_RETAILERS.length === 0 || ALLOWED_AUTO_BUY_RETAILERS.includes(retailer);
  const hardRisk = estimate.riskFlags.some((flag) => ['seller-risk', 'promo-risk'].includes(flag));

  if (hardRisk) reasons.push('hard risk flag');
  if (!trustedRetailer) reasons.push('retailer not auto-buy allowlisted');
  if (product.price > MAX_READY_TO_BUY_PRICE) reasons.push(`above ready cap $${MAX_READY_TO_BUY_PRICE}`);
  if (score < NEEDS_REVIEW_SCORE) return { decision: 'WATCH', automationMode: 'off', reasons: ['below review score', ...reasons] };
  if (hardRisk) return { decision: 'NEEDS_REVIEW', automationMode: 'off', reasons };
  if (score < READY_TO_BUY_SCORE || product.price > MAX_READY_TO_BUY_PRICE) {
    return { decision: 'NEEDS_REVIEW', automationMode: 'off', reasons };
  }

  if (
    BUY_AUTOMATION_ENABLED &&
    BUY_AUTOMATION_MODE === 'auto_buy' &&
    trustedRetailer &&
    product.price <= MAX_AUTO_BUY_PRICE &&
    product.price <= MAX_DAILY_AUTO_BUY_SPEND &&
    estimate.condition.rejected.length === 0 &&
    estimate.riskFlags.every((flag) => !['seller-risk', 'promo-risk'].includes(flag))
  ) {
    return { decision: 'READY_TO_BUY', automationMode: 'auto_buy', reasons: ['auto-buy eligible', ...reasons] };
  }

  if (BUY_AUTOMATION_ENABLED && BUY_AUTOMATION_MODE === 'auto_cart' && trustedRetailer) {
    return { decision: 'READY_TO_BUY', automationMode: 'auto_cart', reasons: ['auto-cart eligible', ...reasons] };
  }

  if (BUY_AUTOMATION_ENABLED && BUY_AUTOMATION_MODE === 'prepare' && trustedRetailer) {
    return { decision: 'READY_TO_BUY', automationMode: 'prepare', reasons: ['checkout prep eligible', ...reasons] };
  }

  return { decision: 'READY_TO_BUY', automationMode: 'off', reasons: ['manual approval required', ...reasons] };
}

function buyPrepCard(product: Product, estimate: ResaleEstimate, decision?: BuyDecision) {
  const floors = laneFloors(estimate.lane);
  const feePercent = estimate.path === 'local' ? RESALE_LOCAL_FEE_PERCENT : RESALE_FEE_PERCENT;
  const shippingBuffer = estimate.path === 'local' ? 0 : RESALE_SHIPPING_BUFFER;
  const maxBuy = (estimate.resaleValue * (1 - feePercent / 100) - shippingBuffer - floors.minProfit) / (1 + RESALE_TAX_PERCENT / 100);
  const venue =
    estimate.path === 'local'
      ? estimate.lane === 'car'
        ? 'Facebook Marketplace / local forums'
        : 'Facebook Marketplace / local pickup'
      : estimate.lane === 'tool'
        ? 'eBay / local pickup fallback'
        : 'eBay / Mercari';
  const checklist = [
    `do not pay over $${Math.max(0, maxBuy).toFixed(0)}`,
    estimate.path === 'local' ? 'confirm local demand before buying' : 'confirm ship cost before buying',
    estimate.condition.allowed.length > 0 ? 'verify condition/photos/return policy' : 'confirm sealed/new condition',
  ];
  if (product.price > maxBuy) checklist.unshift('current price above prep max');
  if (estimate.riskFlags.length > 0) checklist.push(`review ${estimate.riskFlags.slice(0, 3).join(', ')}`);

  return {
    maxPrice: Math.max(0, maxBuy),
    venue,
    net: estimate.resaleValue * (1 - feePercent / 100) - shippingBuffer,
    action: decision === 'READY_TO_BUY' ? 'buy candidate after manual checks' : 'review before buy',
    checklist,
  };
}

function alertTier(discountPercentage: number, confidence: number, anomalyType: string, issues: string[]): AlertTier {
  const softPenalty = issues.some((issue) => ['rebate', 'coupon'].includes(issue)) ? 10 : 0;
  const adjustedConfidence = confidence - softPenalty;

  if (
    (anomalyType === 'decimal_error' && adjustedConfidence >= 90) ||
    (discountPercentage >= MIN_ERROR_DISCOUNT && adjustedConfidence >= 90)
  ) {
    return 'ERROR?';
  }
  if (discountPercentage >= MIN_HOT_DISCOUNT && adjustedConfidence >= 80) {
    return 'HOT';
  }
  return 'WATCH';
}

function isResaleTier(tier: AlertTier) {
  return ['RESALE', 'OPENBOX_RESALE', 'TOOL_RESALE', 'CAR_RESALE'].includes(tier);
}

function alertDecisionLabel(candidate: Candidate): BuyDecision | null {
  if (candidate.buyDecision) return candidate.buyDecision;
  if (candidate.tier === 'WATCH') return 'WATCH';
  return null;
}

function discordRoute(product: Candidate): { webhookUrl: string; mention: string; routeName: string } {
  const defaultWebhook = process.env.DISCORD_WEBHOOK_URL;
  if (!defaultWebhook) throw new Error('DISCORD_WEBHOOK_URL is required');

  return { webhookUrl: defaultWebhook, mention: '', routeName: 'nova-price-error' };
}

function buildComparablePriceMap(products: Product[]) {
  const grouped = new Map<string, number[]>();

  for (const product of products) {
    const issues = qualityIssues(product);
    if (
      issues.some((issue) =>
        ['marketplace', 'stock', 'bad-price', 'price-too-high', 'bad-original-price'].includes(issue) || issue.startsWith('reject:')
      )
    ) {
      continue;
    }

    const signature = productSignature(product);
    if (!signature) continue;
    grouped.set(signature, [...(grouped.get(signature) ?? []), product.price]);
  }

  return grouped;
}

function comparableMedian(product: Product, grouped: Map<string, number[]>): number | undefined {
  const prices = grouped.get(productSignature(product))?.filter((price) => price !== product.price) ?? [];
  return median(prices);
}

async function pickCandidates(products: Product[], store: BotStore): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  const comparablePrices = buildComparablePriceMap(products);

  for (const product of products) {
    const issues = qualityIssues(product);
    const previous = store.getMemory(product.url);
    const history = previous?.history ?? [];
    const peerMedian = comparableMedian(product, comparablePrices);
    const originalPrice = product.originalPrice ?? previous?.price ?? peerMedian;
    const initialResale = estimateResale(product, originalPrice, peerMedian);
    const resaleLane = initialResale?.lane;
    if (isHardFiltered(issues, product, resaleLane)) continue;

    const result = detectAnomaly(product.price, originalPrice ?? null, history, {
      category: product.category,
      timestamp: new Date(),
    });

    const alreadyAlertedAtThisPrice = previous?.alertedPrice === product.price;
    const peerDrop = peerMedian && peerMedian > product.price ? ((peerMedian - product.price) / peerMedian) * 100 : 0;
    const isCrossStoreOutlier = peerDrop >= MIN_CROSS_STORE_DISCOUNT;
    const isAnomaly = result.is_anomaly || isCrossStoreOutlier;
    const anomalyType = result.anomaly_type ?? (isCrossStoreOutlier ? 'historical' : undefined);
    const confidence = Math.max(result.confidence, isCrossStoreOutlier ? Math.min(95, 55 + peerDrop) : 0);
    const discountPercentage = Math.round(Math.max(result.discount_percentage, peerDrop));
    const refinedResale = initialResale ? await refineResaleWithEbayComps(product, initialResale) : undefined;
    const resale = refinedResale?.estimate;
    const comps = refinedResale?.comps;
    const compConfidence = resale ? compConfidenceFor(product, resale, comps) : undefined;
    const score = resale ? applyCompConfidenceToScore(buyScore(product, resale, comps), compConfidence?.confidence ?? 'none') : undefined;
    const decision = resale && score ? buyDecision(product, resale, score.score) : undefined;
    const prep = resale ? buyPrepCard(product, resale, decision?.decision) : undefined;
    const isResaleCandidate = Boolean(resale);

    if ((!isAnomaly || !anomalyType) && !isResaleCandidate) continue;
    if (alreadyAlertedAtThisPrice) continue;
    if (!isResaleCandidate && confidence < MIN_CONFIDENCE) continue;
    if (score && score.score < BUY_SCORE_MIN) continue;

    const familyKey = productFamilyKey(product);
    if (familyKey && store.wasFamilyAlerted(familyKey, product.price)) continue;

    const meetsDecimalErrorOverride = anomalyType === 'decimal_error' && confidence >= 90;
    if (!isResaleCandidate && !meetsDecimalErrorOverride && discountPercentage < categoryMinimumDiscount(product)) continue;

    const tier = resale
      ? tierForLane(resale.lane)
      : alertTier(discountPercentage, Math.round(confidence), anomalyType ?? 'resale_margin', issues);
    if (!isResaleCandidate && tier === 'WATCH' && discountPercentage < MIN_WATCH_DISCOUNT) continue;

    candidates.push({
      ...product,
      originalPrice,
      anomalyType: anomalyType ?? 'resale_margin',
      confidence: resale?.resaleConfidence ?? Math.round(confidence),
      discountPercentage,
      tier,
      familyKey,
      qualityReasons: issues.length > 0 ? issues : ['clean'],
      resaleValue: resale?.resaleValue,
      resaleProfit: resale?.resaleProfit,
      resaleMargin: resale?.resaleMargin,
      resalePath: resale?.path,
      resaleLane: resale?.lane,
      conditionSummary: resale ? conditionSummary(resale.condition) : conditionSummary(conditionProfile(product)),
      compSource: comps?.source,
      compQuery: comps?.query,
      compCount: comps?.count,
      compMedian: comps?.median,
      compRange: comps ? `$${comps.low.toFixed(2)}-$${comps.high.toFixed(2)}` : undefined,
      compConfidence: compConfidence?.confidence,
      compNotes: compConfidence?.notes,
      buyPrepMaxPrice: prep?.maxPrice,
      buyPrepVenue: prep?.venue,
      buyPrepNet: prep?.net,
      buyPrepAction: prep?.action,
      buyPrepChecklist: prep?.checklist,
      buyScore: score?.score,
      buyScoreReasons: score?.reasons,
      buyDecision: decision?.decision,
      automationMode: decision?.automationMode,
      decisionReasons: decision?.reasons,
      riskFlags: resale?.riskFlags,
      localOnly: resale?.localOnly,
      storePickupOnly: resale?.storePickupOnly,
      kitBreakoutValue: resale?.kitBreakoutValue,
    });
  }

  return candidates
    .sort(
      (a, b) =>
        ['WATCH', 'RESALE', 'OPENBOX_RESALE', 'TOOL_RESALE', 'CAR_RESALE', 'HOT', 'ERROR?'].indexOf(b.tier) -
          ['WATCH', 'RESALE', 'OPENBOX_RESALE', 'TOOL_RESALE', 'CAR_RESALE', 'HOT', 'ERROR?'].indexOf(a.tier) ||
        (b.buyScore ?? 0) - (a.buyScore ?? 0) ||
        (b.resaleProfit ?? 0) - (a.resaleProfit ?? 0) ||
        b.discountPercentage - a.discountPercentage ||
        b.confidence - a.confidence
    )
    .slice(0, MAX_PER_RUN);
}

async function sendDiscord(product: Candidate): Promise<void> {
  const route = discordRoute(product);

  const original = product.originalPrice ?? product.price;
  const savings = Math.max(original - product.price, 0);
  const signal =
    isResaleTier(product.tier) && product.resaleProfit !== undefined && product.resaleMargin !== undefined
      ? `est. profit $${product.resaleProfit.toFixed(2)} / ${Math.round(product.resaleMargin)}% margin`
      : `${product.anomalyType} / ${product.confidence}%`;
  const fields = [
    { name: 'Now', value: `$${product.price.toFixed(2)}`, inline: true },
    { name: 'Was', value: `$${original.toFixed(2)}`, inline: true },
    { name: 'Save', value: `$${savings.toFixed(2)}`, inline: true },
  ];
  if (isResaleTier(product.tier)) {
    fields.push(
      { name: 'Lane', value: product.resaleLane ?? 'pc', inline: true },
      { name: 'Resale path', value: product.resalePath ?? 'local', inline: true }
    );
  }
  if (isResaleTier(product.tier) && product.resaleValue !== undefined) {
    fields.push({ name: 'Est resale', value: `$${product.resaleValue.toFixed(2)}`, inline: true });
  }
  if (isResaleTier(product.tier) && product.resaleProfit !== undefined && product.resaleMargin !== undefined) {
    fields.push(
      { name: 'Est profit', value: `$${product.resaleProfit.toFixed(2)}`, inline: true },
      { name: 'Margin', value: `${Math.round(product.resaleMargin)}%`, inline: true },
      { name: 'Condition', value: product.conditionSummary ?? 'new/sealed assumed', inline: false }
    );
  }
  if (isResaleTier(product.tier) && product.buyScore !== undefined) {
    fields.push({ name: 'Buy score', value: `${product.buyScore}/100`, inline: true });
  }
  if (isResaleTier(product.tier) && product.buyDecision) {
    fields.push(
      { name: 'Decision', value: product.buyDecision, inline: true },
      { name: 'Automation', value: product.automationMode ?? 'off', inline: true },
      { name: 'Route', value: route.routeName, inline: true }
    );
  }
  if (isResaleTier(product.tier) && product.buyPrepMaxPrice !== undefined) {
    fields.push(
      { name: 'Max buy', value: `$${product.buyPrepMaxPrice.toFixed(2)}`, inline: true },
      { name: 'Net proceeds', value: `$${product.buyPrepNet?.toFixed(2) ?? 'n/a'}`, inline: true },
      { name: 'Resale venue', value: product.buyPrepVenue ?? 'local/eBay', inline: true },
      { name: 'Prep action', value: product.buyPrepAction ?? 'review before buy', inline: false }
    );
  }
  if (isResaleTier(product.tier) && product.buyPrepChecklist?.length) {
    fields.push({ name: 'Buy checklist', value: product.buyPrepChecklist.join('\n').slice(0, 1024), inline: false });
  }
  if (isResaleTier(product.tier) && product.kitBreakoutValue !== undefined) {
    fields.push({ name: 'Kit breakout', value: `$${product.kitBreakoutValue.toFixed(2)}`, inline: true });
  }
  if (isResaleTier(product.tier) && product.riskFlags?.length) {
    fields.push({ name: 'Risk flags', value: product.riskFlags.join(', ').slice(0, 1024), inline: false });
  }
  if (isResaleTier(product.tier) && product.decisionReasons?.length) {
    fields.push({ name: 'Decision notes', value: product.decisionReasons.join(', ').slice(0, 1024), inline: false });
  }
  if (isResaleTier(product.tier) && product.compSource) {
    fields.push(
      { name: 'Comps', value: `${product.compCount ?? 0} ${product.compSource} @ $${product.compMedian?.toFixed(2) ?? 'n/a'}`, inline: true },
      { name: 'Comp range', value: product.compRange ?? 'n/a', inline: true }
    );
  }
  if (isResaleTier(product.tier) && product.compConfidence) {
    fields.push({
      name: 'Comp confidence',
      value: [product.compConfidence, ...(product.compNotes ?? [])].join(' | ').slice(0, 1024),
      inline: false,
    });
  }
  if (isResaleTier(product.tier) && product.buyScoreReasons?.length) {
    fields.push({ name: 'Score reasons', value: product.buyScoreReasons.join(', ').slice(0, 1024), inline: false });
  }
  fields.push(
    { name: 'Signal', value: signal, inline: false },
    { name: 'Checks', value: product.qualityReasons.join(', '), inline: false }
  );

  const payload = {
    content:
      `${route.mention ? `${route.mention} ` : ''}${
        isResaleTier(product.tier) && product.resaleProfit !== undefined
          ? `${product.tier} +$${product.resaleProfit.toFixed(0)} est at ${product.retailer}`
          : `${product.tier} ${product.discountPercentage}% off at ${product.retailer}`
      }`,
    embeds: [
      {
        title: `[${product.tier}] ${product.title}`.slice(0, 256),
        url: product.url,
        color:
          product.tier === 'ERROR?'
            ? 0xff3333
            : product.tier === 'HOT'
              ? 0xff9900
              : isResaleTier(product.tier)
                ? 0x2ecc71
                : 0x2f80ed,
        fields,
        thumbnail: product.imageUrl ? { url: product.imageUrl } : undefined,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  const response = await fetch(route.webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Discord webhook returned ${response.status}: ${await response.text()}`);
  }
}

async function runOnce(store: BotStore): Promise<void> {
  const targets = await parseTargets();
  const allProducts: Product[] = [];

  console.log(`loaded ${targets.length} target(s)`);

  for (const target of targets) {
    const key = targetKey(target);
    if (store.shouldSkipTarget(key)) {
      console.log(`${target.retailer}: skipped temporary cooldown`);
      continue;
    }

    try {
      const products = await fetchProducts(target);
      console.log(`${target.retailer}: scraped ${products.length} products`);
      allProducts.push(...products);
      await store.recordTargetResult(key, target, products.length);
    } catch (error) {
      console.warn(`${target.retailer}: scrape failed (${briefError(error)})`);
      await store.recordTargetResult(key, target, 0, error);
    }

    if (TARGET_DELAY_MS > 0) await sleep(TARGET_DELAY_MS);
  }

  const candidates = await pickCandidates(allProducts, store);
  const alerted: Candidate[] = [];
  for (const candidate of candidates) {
    if (DRY_RUN) {
      console.log(
        `dry-run alert: [${candidate.tier}] ${candidate.title} at $${candidate.price.toFixed(2)} (${candidate.discountPercentage}% / ${candidate.confidence}%)`
      );
    } else {
      await sendDiscord(candidate);
      alerted.push(candidate);
      console.log(`alerted: ${candidate.title} at $${candidate.price.toFixed(2)}`);
    }
    if (TEST_SEND) break;
  }

  await store.recordProducts(allProducts);
  for (const candidate of alerted) {
    await store.markAlerted(candidate);
    await store.recordAlertSnapshot(candidate);
  }
  console.log(
    `done: ${DRY_RUN ? candidates.length : alerted.length} ${DRY_RUN ? 'candidate(s)' : 'alert(s)'}, ${allProducts.length} product(s) seen`
  );
}

function syntheticProduct(product: Partial<Product> & Pick<Product, 'title' | 'price' | 'originalPrice' | 'category'>): Product {
  const slug = product.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return {
    retailer: 'self-test',
    url: `https://example.com/${slug}`,
    stockStatus: 'unknown',
    scrapedAt: new Date(),
    ...product,
  };
}

function expectTier(candidates: Candidate[], titlePart: string, tier: AlertTier) {
  const candidate = candidates.find((item) => item.title.toLowerCase().includes(titlePart.toLowerCase()));
  if (!candidate) throw new Error(`Expected candidate containing "${titlePart}"`);
  if (candidate.tier !== tier) throw new Error(`Expected ${titlePart} to be ${tier}, got ${candidate.tier}`);
}

function expectNoCandidate(candidates: Candidate[], titlePart: string) {
  const candidate = candidates.find((item) => item.title.toLowerCase().includes(titlePart.toLowerCase()));
  if (candidate) throw new Error(`Expected no candidate containing "${titlePart}", got ${candidate.tier}`);
}

async function runSelfTest(): Promise<void> {
  const products = [
    syntheticProduct({
      title: 'Acer Predator 27 OLED Monitor Open Box Excellent',
      category: 'openbox-monitor',
      price: 300,
      originalPrice: 599,
    }),
    syntheticProduct({
      title: 'Acer Predator 27 OLED Monitor Used Damaged For Parts',
      category: 'openbox-monitor',
      price: 100,
      originalPrice: 599,
    }),
    syntheticProduct({
      title: 'Milwaukee M18 Fuel Drill Impact Driver Battery Charger Combo Kit',
      category: 'tools',
      price: 179,
      originalPrice: 349,
    }),
    syntheticProduct({
      title: 'OBD2 Bidirectional Automotive Diagnostic Scanner Tablet',
      category: 'car-diagnostic',
      price: 199,
      originalPrice: 449,
    }),
    syntheticProduct({
      title: 'ASUS RTX 5070 Graphics Card',
      category: 'gpu',
      price: 399,
      originalPrice: 649,
    }),
    syntheticProduct({
      title: 'Extra $5 off on Apple MacBooks, iPads, and Much More at Woot!',
      category: 'apple-deals-feed',
      price: 5,
      originalPrice: 499,
    }),
  ];

  const store = new JsonStore({});
  const candidates = await pickCandidates(products, store);
  expectTier(candidates, 'open box excellent', 'OPENBOX_RESALE');
  expectNoCandidate(candidates, 'for parts');
  expectTier(candidates, 'milwaukee', 'TOOL_RESALE');
  expectTier(candidates, 'diagnostic scanner', 'CAR_RESALE');
  expectTier(candidates, 'rtx 5070', 'RESALE');
  expectNoCandidate(candidates, 'extra $5 off');
  const tool = candidates.find((candidate) => candidate.title.toLowerCase().includes('milwaukee'));
  if (!tool?.kitBreakoutValue) throw new Error('Expected Milwaukee kit to include breakout value');
  if (!tool.buyDecision) throw new Error('Expected Milwaukee kit to include buy decision');
  if (!tool.buyPrepMaxPrice || tool.buyPrepMaxPrice <= 0) throw new Error('Expected Milwaukee kit to include max buy prep price');
  if (!tool.buyPrepChecklist?.length) throw new Error('Expected Milwaukee kit to include buy prep checklist');
  const reliabilityEstimate: ResaleEstimate = {
    lane: 'pc',
    path: 'local',
    resaleValue: 500,
    resaleProfit: 120,
    resaleMargin: 40,
    resaleConfidence: 90,
    condition: { allowed: [], rejected: [] },
    riskFlags: [],
  };
  const trustedScore = buyScore({ ...products[4], retailer: 'newegg' }, reliabilityEstimate).score;
  const riskyScore = buyScore({ ...products[4], retailer: 'walmart' }, reliabilityEstimate).score;
  if (trustedScore <= riskyScore) throw new Error('Expected trusted retailer to score above marketplace-risk retailer');
  const previousDefaultWebhook = process.env.DISCORD_WEBHOOK_URL;
  const previousReadyWebhook = process.env.DISCORD_READY_TO_BUY_WEBHOOK_URL;
  const previousHotWebhook = process.env.DISCORD_HOT_WEBHOOK_URL;
  try {
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.invalid/default';
    process.env.DISCORD_READY_TO_BUY_WEBHOOK_URL = 'https://discord.invalid/ready';
    process.env.DISCORD_HOT_WEBHOOK_URL = 'https://discord.invalid/hot';
    if (discordRoute({ ...tool, buyDecision: 'READY_TO_BUY' }).routeName !== 'nova-price-error') {
      throw new Error('Expected READY_TO_BUY alert to use Nova Price Error Discord route');
    }
    if (discordRoute({ ...tool, tier: 'HOT', buyDecision: undefined }).routeName !== 'nova-price-error') {
      throw new Error('Expected HOT alert to use Nova Price Error Discord route');
    }
  } finally {
    if (previousDefaultWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = previousDefaultWebhook;
    if (previousReadyWebhook === undefined) delete process.env.DISCORD_READY_TO_BUY_WEBHOOK_URL;
    else process.env.DISCORD_READY_TO_BUY_WEBHOOK_URL = previousReadyWebhook;
    if (previousHotWebhook === undefined) delete process.env.DISCORD_HOT_WEBHOOK_URL;
    else process.env.DISCORD_HOT_WEBHOOK_URL = previousHotWebhook;
  }

  const gpu = candidates.find((candidate) => candidate.title.includes('RTX 5070'));
  if (!gpu) throw new Error('Expected RTX candidate for family dedupe test');
  await store.recordAlertSnapshot(gpu);
  const deduped = await pickCandidates(
    [
      syntheticProduct({
        title: 'ASUS RTX 5070 Graphics Card',
        category: 'gpu',
        price: 399,
        originalPrice: 649,
      }),
    ],
    store
  );
  expectNoCandidate(deduped, 'rtx 5070');

  await runSqlitePersistenceSelfTest();

  console.log('self-test passed: resale lanes, condition filters, and family dedupe');
}

async function runSqlitePersistenceSelfTest(): Promise<void> {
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
        sent_at TEXT NOT NULL
      );
      INSERT INTO alert_snapshots (
        url, family_key, title, retailer, category, price, original_price,
        discount_percentage, confidence, tier, anomaly_type, quality_reasons, image_url, sent_at
      ) VALUES (
        'https://example.com/existing', 'existing-family', 'Existing row', 'self-test',
        'gpu', 199, 399, 50, 90, 'RESALE', 'resale_margin', 'legacy', NULL,
        '2026-01-01T00:00:00.000Z'
      );
    `);

    const sqliteStore = new SqliteStore(db);
    new SqliteStore(db);
    const columns = new Set((db.prepare('PRAGMA table_info(alert_snapshots)').all() as Array<{ name: string }>).map((row) => row.name));
    for (const column of [
      'decision_label',
      'estimated_resale_value',
      'estimated_profit',
      'estimated_margin',
      'buy_score',
      'decision_reason',
      'evaluated_at',
      'comp_confidence',
      'comp_notes',
    ]) {
      if (!columns.has(column)) throw new Error(`Missing migrated alert_snapshots column: ${column}`);
    }

    await sqliteStore.recordAlertSnapshot({
      title: 'Persisted decision self-test',
      price: 299,
      originalPrice: 599,
      retailer: 'self-test',
      category: 'gpu',
      url: 'https://example.com/persisted-decision',
      stockStatus: 'unknown',
      scrapedAt: new Date(),
      anomalyType: 'resale_margin',
      confidence: 93,
      discountPercentage: 50,
      tier: 'RESALE',
      familyKey: 'persisted-decision-family',
      qualityReasons: ['self-test'],
      resaleValue: 520,
      resaleProfit: 125,
      resaleMargin: 42,
      buyScore: 88,
      buyDecision: 'READY_TO_BUY',
      automationMode: 'off',
      decisionReasons: ['manual approval required'],
      compConfidence: 'fair',
      compNotes: ['6 sold comps', 'spread 28%'],
    });
    await sqliteStore.recordAlertSnapshot({
      title: 'Missing optional fields self-test',
      price: 99,
      retailer: 'self-test',
      category: 'accessory',
      url: 'https://example.com/missing-optional-fields',
      stockStatus: 'unknown',
      scrapedAt: new Date(),
      anomalyType: 'percentage_drop',
      confidence: 80,
      discountPercentage: 40,
      tier: 'WATCH',
      familyKey: 'missing-optional-fields-family',
      qualityReasons: ['self-test'],
    });

    const existing = db.prepare("SELECT COUNT(*) AS count FROM alert_snapshots WHERE url = 'https://example.com/existing'").get() as {
      count: number;
    };
    if (existing.count !== 1) throw new Error('Existing alert_snapshots row was not preserved during migration');

    const persisted = db
      .prepare(
        `SELECT decision_label, estimated_resale_value, estimated_profit, estimated_margin,
                confidence, buy_score, decision_reason, evaluated_at, comp_confidence, comp_notes
         FROM alert_snapshots
         WHERE url = 'https://example.com/persisted-decision'`
      )
      .get() as {
      decision_label: string;
      estimated_resale_value: number;
      estimated_profit: number;
      estimated_margin: number;
      confidence: number;
      buy_score: number;
      decision_reason: string;
      evaluated_at: string;
      comp_confidence: string;
      comp_notes: string;
    };
    if (persisted.decision_label !== 'READY_TO_BUY') throw new Error(`Expected READY_TO_BUY, got ${persisted.decision_label}`);
    if (Number(persisted.estimated_resale_value) !== 520) throw new Error('Expected persisted resale value');
    if (Number(persisted.estimated_profit) !== 125) throw new Error('Expected persisted profit');
    if (Number(persisted.estimated_margin) !== 42) throw new Error('Expected persisted margin');
    if (Number(persisted.confidence) !== 93) throw new Error('Expected persisted confidence');
    if (Number(persisted.buy_score) !== 88) throw new Error('Expected persisted buy score');
    if (persisted.decision_reason !== 'manual approval required') throw new Error('Expected persisted decision reason');
    if (!persisted.evaluated_at) throw new Error('Expected evaluated_at timestamp');
    if (persisted.comp_confidence !== 'fair') throw new Error('Expected persisted comp confidence');
    if (persisted.comp_notes !== '6 sold comps; spread 28%') throw new Error('Expected persisted comp notes');

    const missing = db
      .prepare(
        `SELECT decision_label, estimated_resale_value, estimated_profit, estimated_margin,
                buy_score, decision_reason, comp_confidence, comp_notes
         FROM alert_snapshots
         WHERE url = 'https://example.com/missing-optional-fields'`
      )
      .get() as Record<string, unknown>;
    if (missing.decision_label !== 'WATCH') throw new Error('Expected WATCH tier to persist as WATCH decision label');
    for (const key of ['estimated_resale_value', 'estimated_profit', 'estimated_margin', 'buy_score', 'decision_reason']) {
      const value = missing[key];
      if (value !== null) throw new Error('Expected missing optional decision fields to persist as null');
    }

    if (BUY_AUTOMATION_ENABLED) throw new Error('Self-test must not enable buy automation');
  } finally {
    db.close();
  }
}

async function main() {
  await loadRetailerReliabilityRules();

  if (SELF_TEST) {
    await runSelfTest();
    return;
  }

  if (TEST_SEND) {
    const testAlerts: Candidate[] = [
      {
        title: 'PriceHawk synthetic RTX 5070 test alert',
        price: 299.99,
        originalPrice: 599.99,
        retailer: 'test',
        category: 'gpu',
        url: 'https://example.com/pricehawk-test',
        stockStatus: 'unknown',
        scrapedAt: new Date(),
        anomalyType: 'resale_margin',
        confidence: 99,
        discountPercentage: 50,
        tier: 'RESALE',
        familyKey: 'pricehawk synthetic rtx 5070',
        qualityReasons: ['test-send'],
        resaleValue: 520,
        resaleProfit: 125,
        resaleMargin: 42,
        resalePath: 'local',
        resaleLane: 'pc',
        conditionSummary: 'new/sealed assumed',
        buyScore: 88,
        buyScoreReasons: ['estimate-only', 'local-first', 'strong margin'],
        buyDecision: 'READY_TO_BUY',
        automationMode: 'off',
        decisionReasons: ['manual approval required'],
        riskFlags: [],
      },
      {
        title: 'PriceHawk synthetic open-box OLED monitor test alert',
        price: 349.99,
        originalPrice: 699.99,
        retailer: 'test',
        category: 'openbox-monitor',
        url: 'https://example.com/pricehawk-openbox-test',
        stockStatus: 'unknown',
        scrapedAt: new Date(),
        anomalyType: 'resale_margin',
        confidence: 94,
        discountPercentage: 50,
        tier: 'OPENBOX_RESALE',
        familyKey: 'pricehawk synthetic openbox oled',
        qualityReasons: ['test-send', 'condition:open-box'],
        resaleValue: 640,
        resaleProfit: 230,
        resaleMargin: 66,
        resalePath: 'local',
        resaleLane: 'openbox',
        conditionSummary: 'open-box, excellent',
        compSource: 'ebay-sold',
        compQuery: 'oled monitor 240hz',
        compCount: 6,
        compMedian: 640,
        compRange: '$590.00-$699.00',
        buyScore: 91,
        buyScoreReasons: ['6 eBay sold comps', 'local-first', 'condition:open-box/excellent', 'strong profit'],
        buyDecision: 'READY_TO_BUY',
        automationMode: 'off',
        decisionReasons: ['manual approval required'],
        riskFlags: ['condition-risk', 'store-pickup-only'],
        storePickupOnly: true,
      },
      {
        title: 'PriceHawk synthetic Milwaukee combo kit test alert',
        price: 179.99,
        originalPrice: 349.99,
        retailer: 'test',
        category: 'tools',
        url: 'https://example.com/pricehawk-tool-test',
        stockStatus: 'unknown',
        scrapedAt: new Date(),
        anomalyType: 'resale_margin',
        confidence: 91,
        discountPercentage: 49,
        tier: 'TOOL_RESALE',
        familyKey: 'pricehawk synthetic tool',
        qualityReasons: ['test-send'],
        resaleValue: 320,
        resaleProfit: 125,
        resaleMargin: 69,
        resalePath: 'local',
        resaleLane: 'tool',
        conditionSummary: 'new/sealed assumed',
        buyScore: 86,
        buyScoreReasons: ['estimate-only', 'local-first', 'tool liquidity', 'strong margin'],
        buyDecision: 'READY_TO_BUY',
        automationMode: 'off',
        decisionReasons: ['manual approval required'],
        riskFlags: [],
        kitBreakoutValue: 320,
      },
      {
        title: 'PriceHawk synthetic OBD2 scanner test alert',
        price: 199.99,
        originalPrice: 449.99,
        retailer: 'test',
        category: 'car-diagnostic',
        url: 'https://example.com/pricehawk-car-test',
        stockStatus: 'unknown',
        scrapedAt: new Date(),
        anomalyType: 'resale_margin',
        confidence: 92,
        discountPercentage: 56,
        tier: 'CAR_RESALE',
        familyKey: 'pricehawk synthetic car',
        qualityReasons: ['test-send'],
        resaleValue: 410,
        resaleProfit: 190,
        resaleMargin: 95,
        resalePath: 'local',
        resaleLane: 'car',
        conditionSummary: 'new/sealed assumed',
        buyScore: 82,
        buyScoreReasons: ['estimate-only', 'local-first', 'car liquidity risk', 'strong margin'],
        buyDecision: 'NEEDS_REVIEW',
        automationMode: 'off',
        decisionReasons: ['car fitment review'],
        riskFlags: ['fitment/liquidity-risk'],
        localOnly: true,
      },
    ];
    for (const alert of testAlerts) await sendDiscord(alert);
    console.log(`test alerts sent: ${testAlerts.length}`);
    return;
  }

  const store = await createStore();
  try {
    do {
      await runOnce(store);
      if (LOOP) await sleep(INTERVAL_MS);
    } while (LOOP);
  } finally {
    await store.close();
  }
}

main().catch((error) => {
  console.error('Fatal discord price bot error:', error);
  process.exit(1);
});

process.on('unhandledRejection', (error) => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('Target page, context or browser has been closed')) {
    console.warn('playwright page closed during scrape; continuing');
    return;
  }

  console.error('Unhandled bot rejection:', error);
});
