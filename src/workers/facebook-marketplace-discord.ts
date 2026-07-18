import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import {
  loadMarketplaceTargets,
  scoreMarketplaceListings,
  type MarketplaceRawListing,
  type MarketplaceScoredListing,
} from './facebook-marketplace-scorer';

const RAW_LISTINGS_FILE = process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_RAW_LISTINGS_FILE;
const TEST_SEND = process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_TEST_SEND === 'true';
const DRY_RUN = process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_DRY_RUN === 'true';
const MAX_ALERTS = Number.parseInt(process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_MAX_ALERTS || '8', 10);
const SKIP_ALERTS = Number.parseInt(process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_SKIP_ALERTS || '0', 10);

const RECENT_MARKETPLACE_LISTINGS: MarketplaceRawListing[] = [
  {
    text: '$40 $50 a Milwaukee M12 & M18 Multi-Voltage Rapid Battery Charger Tulsa, OK',
    href: 'https://www.facebook.com/marketplace/item/1923304895018389/',
  },
  {
    text: '$55 Milwaukee m18 1.5 battery and charger Tulsa, OK',
    href: 'https://www.facebook.com/marketplace/item/1418110003517389/',
  },
  {
    text: '$60 Milwaukee M18 XC 5.0 Battery New! Broken Arrow, OK',
    href: 'https://www.facebook.com/marketplace/item/3966731270289964/',
  },
  {
    text: '$300 $400 MacBook Air M1 2020 Tulsa, OK',
    href: 'https://www.facebook.com/marketplace/item/26836407102719786/',
  },
  {
    text: '$65 battery 5.0 Milwaukee m18 one for 65 2 for 125 Tulsa, OK',
    href: 'https://www.facebook.com/marketplace/item/1327834092790355/',
  },
  {
    text: '$35 $50 Milwaukee M18 18V Cordless 1/4” Hex Impact Driver with XC 5.0 Battery- used Claremore, OK',
    href: 'https://www.facebook.com/marketplace/item/1731082291563165/',
  },
  {
    text: '$70 $80 Milwaukee M18 Brushless Drill with 6.0Ah Battery Glenpool, OK',
    href: 'https://www.facebook.com/marketplace/item/2260130424753489/',
  },
  {
    text: '$60 Milwaukee M18 REDLITHIUM XC5.0 Battery 48-11-1850 $60 (each one) Tulsa, OK',
    href: 'https://www.facebook.com/marketplace/item/1378633121066809/',
  },
];

async function loadRawListings() {
  if (RAW_LISTINGS_FILE) {
    const parsed = JSON.parse(await readFile(RAW_LISTINGS_FILE, 'utf8')) as MarketplaceRawListing[];
    if (!Array.isArray(parsed)) throw new Error(`${RAW_LISTINGS_FILE} must contain a JSON array`);
    return parsed;
  }

  if (TEST_SEND) return RECENT_MARKETPLACE_LISTINGS;
  throw new Error('Set PRICE_BOT_FACEBOOK_MARKETPLACE_RAW_LISTINGS_FILE or PRICE_BOT_FACEBOOK_MARKETPLACE_TEST_SEND=true');
}

function discordWebhookUrl() {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) throw new Error('DISCORD_WEBHOOK_URL is required');
  return webhookUrl;
}

function cleanFacebookUrl(url?: string) {
  return url?.split('?')[0];
}

function alertColor(candidate: MarketplaceScoredListing) {
  if (candidate.recommendation === 'READY_TO_BUY') return 0x2ecc71;
  if (candidate.recommendation === 'NEGOTIATE') return 0xffc107;
  if (candidate.recommendation === 'REVIEW') return 0x2f80ed;
  if (candidate.decision === 'NEEDS_REVIEW') return 0xffc107;
  return 0x2f80ed;
}

function money(value: number) {
  return `$${value.toFixed(2)}`;
}

function pct(value: number) {
  return `${Math.round(value)}%`;
}

function fieldValue(value: string, limit = 1024) {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 3)}...` : normalized || 'n/a';
}

function compsSummary(candidate: MarketplaceScoredListing) {
  if (candidate.valuation.compsUsed.length === 0) return 'No exact sold comps stored';
  return candidate.valuation.compsUsed
    .slice(0, 3)
    .map((comp) => `${money(comp.soldPrice + (comp.shipping ?? 0))} - ${comp.title}`)
    .join('\n');
}

async function sendMarketplaceDiscord(candidate: MarketplaceScoredListing) {
  const href = cleanFacebookUrl(candidate.href);
  const fields = [
    { name: 'Source', value: 'Facebook Marketplace', inline: true },
    { name: 'Lane', value: candidate.lane, inline: true },
    { name: 'Recommendation', value: candidate.recommendation, inline: true },
    { name: 'Identified', value: fieldValue(candidate.identity.identifiedProduct, 256), inline: false },
    {
      name: 'Confidence',
      value: `Identity ${pct(candidate.identity.identityConfidence)} | OEM ${pct(candidate.identity.authenticityConfidence)} | Condition ${pct(
        candidate.identity.conditionConfidence
      )}`,
      inline: false,
    },
    {
      name: 'Ask / median / gross',
      value: `${money(candidate.valuation.askingPrice)} / ${money(candidate.valuation.conservativeMedianSoldValue)} / ${money(
        candidate.valuation.expectedGrossResale
      )}`,
      inline: false,
    },
    {
      name: 'Costs',
      value: `Fees ${money(candidate.valuation.fees)} | Ship ${money(candidate.valuation.shipping)} | Test ${money(
        candidate.valuation.testingRepairReserve
      )} | Risk ${money(candidate.valuation.riskReserve)}`,
      inline: false,
    },
    {
      name: 'Net / profit / ROI',
      value: `${money(candidate.valuation.estimatedNetProceeds)} / ${money(candidate.valuation.estimatedProfit)} / ${pct(
        candidate.valuation.roiPercent
      )}`,
      inline: false,
    },
    { name: 'Max offer', value: money(candidate.valuation.maximumRecommendedOffer), inline: true },
    { name: 'Score', value: `${candidate.score}/100`, inline: true },
    { name: 'Reasoning', value: fieldValue(candidate.plainEnglishReasoning.join('; ')), inline: false },
    { name: 'Comps used', value: fieldValue(compsSummary(candidate)), inline: false },
  ];

  if (candidate.location) fields.push({ name: 'Location', value: candidate.location, inline: true });
  if (candidate.warningFlags.length) fields.push({ name: 'Warnings', value: fieldValue(candidate.warningFlags.join(', ')), inline: false });
  if (candidate.riskFlags.length) fields.push({ name: 'Risk notes', value: fieldValue(candidate.riskFlags.join(', ')), inline: false });

  const payload = {
    content: `FB MARKETPLACE ${candidate.recommendation} ${money(candidate.valuation.estimatedProfit)} est | ${candidate.title}`,
    embeds: [
      {
        title: `[FB ${candidate.recommendation}] ${candidate.title}`.slice(0, 256),
        url: href,
        color: alertColor(candidate),
        fields,
        thumbnail: candidate.img ? { url: candidate.img } : undefined,
        footer: { text: 'Nova Price Error | Marketplace read-only scan' },
        timestamp: new Date().toISOString(),
      },
    ],
  };

  let response: Response | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    response = await fetch(discordWebhookUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (response.status !== 429) break;

    const rateLimit = (await response.json().catch(() => undefined)) as { retry_after?: number } | undefined;
    const retryAfterMs = Math.ceil((rateLimit?.retry_after ?? 1) * 1000) + 250;
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
  }

  if (!response || !response.ok) {
    const status = response?.status ?? 'no response';
    const body = response ? await response.text() : 'request did not return a response';
    throw new Error(`Discord webhook returned ${status}: ${body}`);
  }
}

async function main() {
  const targets = await loadMarketplaceTargets();
  const rawListings = await loadRawListings();
  const candidates = scoreMarketplaceListings(rawListings, targets)
    .filter((candidate) => candidate.decision === 'READY_TO_BUY' || candidate.decision === 'NEEDS_REVIEW')
    .slice(SKIP_ALERTS)
    .slice(0, MAX_ALERTS);

  if (candidates.length === 0) {
    console.log(`facebook marketplace discord: scanned ${rawListings.length} listing(s), no candidates`);
    return;
  }

  for (const candidate of candidates) {
    if (DRY_RUN) {
      console.log(
        `dry-run discord: [${candidate.recommendation}/${candidate.decision}] ${candidate.title} ask ${money(
          candidate.price
        )} net ${money(candidate.valuation.estimatedNetProceeds)} profit ${money(candidate.valuation.estimatedProfit)} roi ${pct(
          candidate.valuation.roiPercent
        )} warnings=${candidate.warningFlags.join(',') || 'none'}`
      );
      continue;
    }
    await sendMarketplaceDiscord(candidate);
    console.log(`discord sent: [${candidate.recommendation}/${candidate.decision}] ${candidate.title}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
