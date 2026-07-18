import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type MarketplaceLane = 'pc' | 'tool' | 'car';
type MarketplaceDecision = 'READY_TO_BUY' | 'NEEDS_REVIEW' | 'WATCH' | 'REJECTED';
type MarketplaceRecommendation = 'READY_TO_BUY' | 'NEGOTIATE' | 'REVIEW' | 'PASS';
type BatteryKind =
  | 'genuine_oem_battery'
  | 'aftermarket_compatible'
  | 'empty_shell'
  | 'adapter'
  | 'charger'
  | 'tool_bundle'
  | 'mixed_lot'
  | 'parts_or_untested'
  | 'unknown';

export type MarketplaceSearchTarget = {
  query: string;
  lane: MarketplaceLane;
  requireAny?: string[];
  requireAll?: string[];
  rejectAny?: string[];
  riskAny?: string[];
  minPrice: number;
  maxPrice: number;
  estimatedResale: number;
  minProfit?: number;
  minMarginPercent?: number;
  readyScore?: number;
  reviewScore?: number;
};

export type MarketplaceSoldComp = {
  title: string;
  soldPrice: number;
  shipping?: number;
  condition?: string;
  url?: string;
  soldAt?: string;
  isActive?: boolean;
};

export type MarketplaceRawListing = {
  text: string;
  href?: string;
  img?: string;
  seller?: string;
  description?: string;
  photoText?: string;
  soldComps?: MarketplaceSoldComp[];
};

export type MarketplaceIdentity = {
  productType: string;
  identifiedProduct: string;
  modelNumber?: string;
  platform?: string;
  capacityAh?: number;
  quantity: number;
  batteryKind?: BatteryKind;
  identityConfidence: number;
  authenticityConfidence: number;
  conditionConfidence: number;
  evidence: string[];
};

export type MarketplaceValuation = {
  askingPrice: number;
  conservativeMedianSoldValue: number;
  expectedGrossResale: number;
  fees: number;
  shipping: number;
  testingRepairReserve: number;
  riskReserve: number;
  estimatedNetProceeds: number;
  estimatedProfit: number;
  roiPercent: number;
  maximumRecommendedOffer: number;
  compsUsed: MarketplaceSoldComp[];
};

export type MarketplaceScoredListing = {
  query: string;
  lane: MarketplaceLane;
  title: string;
  price: number;
  location?: string;
  raw: string;
  estimatedResale: number;
  estimatedProfit: number;
  marginPercent: number;
  score: number;
  decision: MarketplaceDecision;
  recommendation: MarketplaceRecommendation;
  identity: MarketplaceIdentity;
  valuation: MarketplaceValuation;
  plainEnglishReasoning: string[];
  riskFlags: string[];
  warningFlags: string[];
  rejectReason?: string;
  href?: string;
  img?: string;
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MARKETPLACE_CONFIG =
  process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_TARGETS_FILE ||
  path.resolve(__dirname, '../../config/facebook-marketplace-searches.json');
const SELF_TEST = process.env.PRICE_BOT_FACEBOOK_MARKETPLACE_SELF_TEST === 'true';
const EBAY_FEE_PERCENT = Number.parseFloat(process.env.PRICE_BOT_MARKETPLACE_EBAY_FEE_PERCENT || '13.25');
const PAYMENT_FEE_PERCENT = Number.parseFloat(process.env.PRICE_BOT_MARKETPLACE_PAYMENT_FEE_PERCENT || '0');
const DEFAULT_SHIPPING = Number.parseFloat(process.env.PRICE_BOT_MARKETPLACE_DEFAULT_SHIPPING || '12');
const DEFAULT_PACKAGING = Number.parseFloat(process.env.PRICE_BOT_MARKETPLACE_DEFAULT_PACKAGING || '2');
const DEFAULT_RISK_RESERVE_PERCENT = Number.parseFloat(process.env.PRICE_BOT_MARKETPLACE_RISK_RESERVE_PERCENT || '8');
const BATTERY_TESTING_RESERVE = Number.parseFloat(process.env.PRICE_BOT_MARKETPLACE_BATTERY_TESTING_RESERVE || '8');

const MILWAUKEE_BATTERY_MODELS: Record<string, { platform: string; capacityAh: number }> = {
  '48-11-1812': { platform: 'M18', capacityAh: 1.5 },
  '48-11-1815': { platform: 'M18', capacityAh: 1.5 },
  '48-11-1820': { platform: 'M18', capacityAh: 2 },
  '48-11-1828': { platform: 'M18', capacityAh: 3 },
  '48-11-1835': { platform: 'M18', capacityAh: 3 },
  '48-11-1840': { platform: 'M18', capacityAh: 4 },
  '48-11-1850': { platform: 'M18', capacityAh: 5 },
  '48-11-1865': { platform: 'M18', capacityAh: 6 },
  '48-11-1880': { platform: 'M18', capacityAh: 8 },
  '48-11-1812S': { platform: 'M18', capacityAh: 12 },
  '48-11-2420': { platform: 'M12', capacityAh: 2 },
  '48-11-2430': { platform: 'M12', capacityAh: 3 },
  '48-11-2440': { platform: 'M12', capacityAh: 4 },
  '48-11-2450': { platform: 'M12', capacityAh: 5 },
  '48-11-2460': { platform: 'M12', capacityAh: 6 },
};

function normalize(text: string) {
  return text.toLowerCase().replace(/[^\w.$-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function includesTerm(text: string, term: string) {
  const haystack = normalize(text);
  const needle = normalize(term);
  if (!needle) return false;
  const pattern = needle
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  return new RegExp(`\\b${pattern}\\b`, 'i').test(haystack);
}

function hasAny(text: string, terms?: string[]) {
  return !terms || terms.length === 0 || terms.some((term) => includesTerm(text, term));
}

function hasAll(text: string, terms?: string[]) {
  return !terms || terms.length === 0 || terms.every((term) => includesTerm(text, term));
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function median(values: number[]) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export async function loadMarketplaceTargets(file = DEFAULT_MARKETPLACE_CONFIG): Promise<MarketplaceSearchTarget[]> {
  const targets = JSON.parse(await readFile(file, 'utf8')) as MarketplaceSearchTarget[];
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error(`${file} must contain at least one Marketplace target`);
  }

  for (const target of targets) {
    if (!target.query || !target.lane || !Number.isFinite(target.minPrice) || !Number.isFinite(target.maxPrice)) {
      throw new Error(`Invalid Marketplace target: ${JSON.stringify(target)}`);
    }
    if (!Number.isFinite(target.estimatedResale) || target.estimatedResale <= 0) {
      throw new Error(`Marketplace target needs estimatedResale: ${target.query}`);
    }
  }

  return targets;
}

export function parseMarketplaceListing(rawText: string) {
  const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
  const priceMatches = Array.from(raw.matchAll(/\$\s*([0-9][0-9,]*(?:\.\d{2})?)/g));
  const priceMatch = priceMatches[0];
  const price = priceMatch ? Number.parseFloat(priceMatch[1].replace(/,/g, '')) : undefined;
  let title = raw;

  if (priceMatch && priceMatch.index !== undefined) title = raw.slice(priceMatch.index + priceMatch[0].length).trim();

  title = title.replace(/^(just listed|pending|sold|ships to you|listed \d+\w* ago)\s+/i, '').trim();
  const locationMatch = title.match(/\b([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3},\s*(?:OK|MO|AR|KS|TX))\b\s*$/);
  const location = locationMatch?.[1];
  if (location && locationMatch.index !== undefined) title = title.slice(0, locationMatch.index).trim();
  if (priceMatches.length > 1) title = title.replace(/^\$\s*[0-9][0-9,]*(?:\.\d{2})?\s*/, '').trim();

  return { price, title, location, raw };
}

function extractModel(text: string) {
  const match = text.match(/\b48-11-[0-9]{4}[A-Z]?\b/i);
  return match?.[0].toUpperCase();
}

function extractCapacityAh(text: string) {
  const patterns = [
    /\b([0-9]{1,2}(?:\.[0-9])?)\s*(?:ah|amp\s*hour|amp-hour)\b/gi,
    /\b(?:battery|batteries)\s+([0-9]{1,2}(?:\.[0-9])?)\b/gi,
    /\b([0-9](?:\.[0-9]))\s*(?:battery|batteries)\b/gi,
    /\bxc\s*([0-9](?:\.[0-9])?)\b/gi,
  ];

  for (const pattern of patterns) {
    for (const match of Array.from(text.matchAll(pattern))) {
      const index = match.index ?? 0;
      const before = text.slice(Math.max(0, index - 6), index).toLowerCase();
      const value = Number.parseFloat(match[1]);
      if (before.includes('$') || /\bfor\s*$/.test(before) || value > 15) continue;
      return value;
    }
  }

  return undefined;
}

function extractQuantity(text: string) {
  const normalized = normalize(text);
  if (/\b(one|1)\s+for\s+\$?\d+\s+(?:and\s+)?(?:two|2)\s+for\b/.test(normalized)) return 1;
  const pair = normalized.match(/\b(?:pair|two|2)\s+(?:pack|batteries|battery)\b/) || normalized.match(/\b(?:qty|quantity)\s*[:#]?\s*2\b/);
  if (pair) return 2;
  const pack = normalized.match(/\b([2-9])\s*(?:pack|pk)\b/);
  if (pack) return Number.parseInt(pack[1], 10);
  return 1;
}

function isBatterySearch(target: MarketplaceSearchTarget) {
  return includesTerm(target.query, 'milwaukee m18 battery');
}

function classifyMilwaukeeBattery(rawListing: MarketplaceRawListing, title: string): MarketplaceIdentity {
  const combined = `${title} ${rawListing.text} ${rawListing.description ?? ''} ${rawListing.photoText ?? ''}`;
  const text = normalize(combined);
  const photoText = normalize(rawListing.photoText ?? '');
  const evidence: string[] = [];
  const modelNumber = extractModel(combined);
  const modelFacts = modelNumber ? MILWAUKEE_BATTERY_MODELS[modelNumber] : undefined;
  const platform = modelFacts?.platform ?? (includesTerm(text, 'm18') ? 'M18' : includesTerm(text, 'm12') ? 'M12' : undefined);
  const capacityAh = modelFacts?.capacityAh ?? extractCapacityAh(combined);
  const quantity = extractQuantity(combined);
  const hasBatteryTerm = /\b(battery|batteries|redlithium|xc|high output|ho)\b/.test(text);
  const hasBatteryPackEvidence =
    /\b(redlithium|xc\s*[0-9](?:\.[0-9])?|high output|ho|[0-9]{1,2}(?:\.[0-9])?\s*ah|(?:battery|batteries)\s+[0-9]{1,2}(?:\.[0-9])?|[0-9](?:\.[0-9])\s*(?:battery|batteries)|48-11-[0-9]{4}[a-z]?)\b/.test(
      text
    );
  const hasTool = /\b(drill|driver|impact|saw|grinder|tool|kit|combo|brushless|fuel|hex)\b/.test(text);
  const hasCharger = /\b(charger|charging|multi-voltage|rapid charge|rapid charger)\b/.test(text);
  const badCondition = /\b(for parts|parts only|dead|untested|not tested|not charging|damaged|core only|as is|as-is|reconditioned|recovered|cells replaced)\b/.test(text);
  const aftermarket = /\b(aftermarket|compatible|replacement|generic|knockoff|copy|not oem|for milwaukee|fits milwaukee)\b/.test(text);
  const shell = /\b(shell|case|housing|empty|plastic only|no cells)\b/.test(text);
  const adapter = /\b(adapter|adaptor|converter|mount|holder)\b/.test(text);
  const stockPhoto = /\b(stock photo|stock image|picture for reference|photos? for reference|not actual)\b/.test(text);
  const genuineEvidence = /\b(genuine|oem|authentic|redlithium|milwaukee)\b/.test(text) && !aftermarket;
  const mixedLot = quantity > 1 || /\b(lot|bundle|set|misc|assorted|multiple)\b/.test(text);

  let batteryKind: BatteryKind = 'unknown';
  if (badCondition) batteryKind = 'parts_or_untested';
  else if (shell) batteryKind = 'empty_shell';
  else if (adapter) batteryKind = 'adapter';
  else if (hasCharger && !hasBatteryPackEvidence) batteryKind = 'charger';
  else if (aftermarket) batteryKind = 'aftermarket_compatible';
  else if (hasTool && hasBatteryTerm) batteryKind = 'tool_bundle';
  else if (mixedLot && hasBatteryTerm) batteryKind = 'mixed_lot';
  else if (platform && capacityAh && hasBatteryTerm && genuineEvidence) batteryKind = 'genuine_oem_battery';

  if (modelNumber) evidence.push(`model:${modelNumber}`);
  if (platform) evidence.push(`platform:${platform}`);
  if (capacityAh) evidence.push(`capacity:${capacityAh}Ah`);
  if (quantity > 1) evidence.push(`quantity:${quantity}`);
  if (genuineEvidence) evidence.push('oem-wording');
  if (stockPhoto) evidence.push('stock-photo-warning');

  let identityConfidence = 20;
  if (modelNumber) identityConfidence += 45;
  if (platform) identityConfidence += 15;
  if (capacityAh) identityConfidence += 15;
  if (hasBatteryTerm) identityConfidence += 10;
  if (batteryKind !== 'genuine_oem_battery') identityConfidence -= 20;
  if (hasTool || mixedLot || stockPhoto) identityConfidence -= 12;

  let authenticityConfidence = genuineEvidence ? 70 : 35;
  if (modelNumber) authenticityConfidence += 10;
  if (aftermarket || shell || adapter) authenticityConfidence = 5;
  if (stockPhoto) authenticityConfidence -= 25;

  let conditionConfidence = /\b(new|sealed|unused)\b/.test(text) ? 80 : /\b(used)\b/.test(text) ? 45 : 55;
  if (badCondition) conditionConfidence = 5;
  if (stockPhoto) conditionConfidence -= 20;

  if (photoText) {
    const photoModel = extractModel(photoText);
    const photoCapacity = extractCapacityAh(photoText);
    if (photoModel && modelNumber && photoModel !== modelNumber) {
      evidence.push(`photo-title-model-mismatch:${photoModel}`);
      identityConfidence -= 35;
    }
    if (photoCapacity && capacityAh && photoCapacity !== capacityAh) {
      evidence.push(`photo-title-capacity-mismatch:${photoCapacity}Ah`);
      identityConfidence -= 25;
    }
  }

  return {
    productType: 'milwaukee-battery',
    identifiedProduct:
      batteryKind === 'genuine_oem_battery'
        ? `Milwaukee ${platform ?? 'unknown'} ${capacityAh ?? '?'}Ah battery${quantity > 1 ? ` x${quantity}` : ''}`
        : `Milwaukee battery listing classified as ${batteryKind.replace(/_/g, ' ')}`,
    modelNumber,
    platform,
    capacityAh,
    quantity,
    batteryKind,
    identityConfidence: Math.round(clamp(identityConfidence, 0, 100)),
    authenticityConfidence: Math.round(clamp(authenticityConfidence, 0, 100)),
    conditionConfidence: Math.round(clamp(conditionConfidence, 0, 100)),
    evidence,
  };
}

function genericIdentity(rawListing: MarketplaceRawListing, target: MarketplaceSearchTarget, title: string): MarketplaceIdentity {
  const text = `${title} ${rawListing.description ?? ''} ${rawListing.photoText ?? ''}`;
  return {
    productType: target.lane,
    identifiedProduct: title,
    quantity: extractQuantity(text),
    identityConfidence: hasAny(text, target.requireAny) && hasAll(text, target.requireAll) ? 75 : 40,
    authenticityConfidence: 60,
    conditionConfidence: /\b(new|sealed|unused|excellent)\b/i.test(text) ? 75 : /\b(used)\b/i.test(text) ? 50 : 60,
    evidence: [],
  };
}

function compMatchesIdentity(comp: MarketplaceSoldComp, identity: MarketplaceIdentity) {
  if (comp.isActive) return false;
  const title = normalize(comp.title);
  if (identity.productType === 'milwaukee-battery') {
    if (identity.batteryKind !== 'genuine_oem_battery') return false;
    if (identity.modelNumber && !includesTerm(title, identity.modelNumber)) return false;
    if (!identity.modelNumber) {
      if (!identity.platform || !identity.capacityAh) return false;
      if (!includesTerm(title, identity.platform)) return false;
      if (!new RegExp(`\\b${identity.capacityAh}(?:\\.0)?\\s*(?:ah|amp)\\b`, 'i').test(title)) return false;
    }
    if (/\b(aftermarket|compatible|replacement|shell|case|adapter|charger|tool|drill|impact|lot|bundle|for parts|untested)\b/.test(title)) return false;
    return true;
  }
  return true;
}

function conservativeSoldMedian(rawListing: MarketplaceRawListing, identity: MarketplaceIdentity, fallback: number) {
  const comps = (rawListing.soldComps ?? []).filter((comp) => compMatchesIdentity(comp, identity));
  if (comps.length < 3) return { medianSold: fallback, compsUsed: comps, compConfidence: 'insufficient' as const };
  const prices = comps.map((comp) => comp.soldPrice + (comp.shipping ?? 0));
  const center = median(prices) ?? fallback;
  const filtered = prices.filter((price) => price >= center * 0.65 && price <= center * 1.35);
  const finalPrices = filtered.length >= 3 ? filtered : prices;
  return {
    medianSold: Math.min(median(finalPrices) ?? fallback, fallback),
    compsUsed: comps.filter((comp) => finalPrices.includes(comp.soldPrice + (comp.shipping ?? 0))).slice(0, 8),
    compConfidence: finalPrices.length >= 5 ? ('fair' as const) : ('weak' as const),
  };
}

function valuationFor(rawListing: MarketplaceRawListing, target: MarketplaceSearchTarget, price: number, identity: MarketplaceIdentity): MarketplaceValuation {
  const { medianSold, compsUsed } = conservativeSoldMedian(rawListing, identity, target.estimatedResale);
  const quantity = identity.productType === 'milwaukee-battery' && identity.batteryKind === 'genuine_oem_battery' ? identity.quantity : 1;
  const gross = medianSold * quantity;
  const feeRate = (EBAY_FEE_PERCENT + PAYMENT_FEE_PERCENT) / 100;
  const fees = gross * feeRate;
  const shipping = identity.productType === 'milwaukee-battery' ? DEFAULT_SHIPPING + DEFAULT_PACKAGING : DEFAULT_SHIPPING + DEFAULT_PACKAGING;
  const testingRepairReserve = identity.productType === 'milwaukee-battery' ? BATTERY_TESTING_RESERVE * quantity : Math.max(5, gross * 0.03);
  const reservePercent =
    identity.authenticityConfidence < 60 || identity.conditionConfidence < 55 || identity.identityConfidence < 70
      ? DEFAULT_RISK_RESERVE_PERCENT + 7
      : DEFAULT_RISK_RESERVE_PERCENT;
  const riskReserve = gross * (reservePercent / 100);
  const net = Math.max(0, gross - fees - shipping - testingRepairReserve - riskReserve);
  const profit = net - price;
  const roi = price > 0 ? (profit / price) * 100 : 0;
  const maximumRecommendedOffer = Math.max(0, net / 1.4);
  return {
    askingPrice: price,
    conservativeMedianSoldValue: medianSold,
    expectedGrossResale: gross,
    fees,
    shipping,
    testingRepairReserve,
    riskReserve,
    estimatedNetProceeds: net,
    estimatedProfit: profit,
    roiPercent: roi,
    maximumRecommendedOffer,
    compsUsed,
  };
}

function recommendationFor(identity: MarketplaceIdentity, valuation: MarketplaceValuation, target: MarketplaceSearchTarget, rawListing: MarketplaceRawListing) {
  const warnings: string[] = [];
  const reasons: string[] = [];
  const minProfit = target.minProfit ?? 25;
  const minMargin = target.minMarginPercent ?? 40;

  if (identity.productType === 'milwaukee-battery') {
    if (
      identity.batteryKind === 'empty_shell' ||
      identity.batteryKind === 'adapter' ||
      identity.batteryKind === 'charger' ||
      identity.batteryKind === 'parts_or_untested'
    ) {
      warnings.push(`not-resale-battery:${identity.batteryKind}`);
      reasons.push('listing is not a tested genuine battery resale candidate');
      return { recommendation: 'PASS' as const, decision: 'WATCH' as const, warnings, reasons };
    }
    if (identity.batteryKind !== 'genuine_oem_battery') warnings.push(`not-oem-battery:${identity.batteryKind ?? 'unknown'}`);
    if (!identity.modelNumber && (!identity.platform || !identity.capacityAh)) warnings.push('missing-exact-model-or-capacity');
    if (valuation.compsUsed.length < 3) warnings.push('insufficient-exact-sold-comps');
    if (identity.authenticityConfidence < 70) warnings.push('uncertain-oem-status');
    if (identity.conditionConfidence < 50) warnings.push('uncertain-condition');
    if (identity.identityConfidence < 75) warnings.push('ambiguous-identity');
  } else if (valuation.compsUsed.length < 3) {
    warnings.push('insufficient-sold-comps');
  }

  if (rawListing.photoText && identity.evidence.some((item) => item.includes('mismatch'))) warnings.push('visible-model-mismatch');
  if (valuation.askingPrice >= valuation.estimatedNetProceeds) {
    reasons.push('asking price is at or above conservative net resale proceeds');
    return { recommendation: 'PASS' as const, decision: 'WATCH' as const, warnings, reasons };
  }
  if (valuation.estimatedProfit < 15) {
    reasons.push('estimated profit is below $15 pass floor');
    return { recommendation: 'PASS' as const, decision: 'WATCH' as const, warnings, reasons };
  }
  if (warnings.length > 0) {
    reasons.push('identity, OEM status, condition, or comp support needs manual review');
    return { recommendation: valuation.estimatedProfit >= minProfit ? ('NEGOTIATE' as const) : ('REVIEW' as const), decision: 'NEEDS_REVIEW' as const, warnings, reasons };
  }
  if (valuation.estimatedProfit >= 25 && valuation.roiPercent >= 40 && valuation.estimatedProfit >= minProfit && valuation.roiPercent >= minMargin) {
    reasons.push('net profit and ROI clear READY_TO_BUY floors after fees, shipping, and reserves');
    return { recommendation: 'READY_TO_BUY' as const, decision: 'READY_TO_BUY' as const, warnings, reasons };
  }
  reasons.push('profit exists, but not enough for automatic buy recommendation');
  return { recommendation: 'NEGOTIATE' as const, decision: 'NEEDS_REVIEW' as const, warnings, reasons };
}

function scoreFromEvaluation(identity: MarketplaceIdentity, valuation: MarketplaceValuation, recommendation: MarketplaceRecommendation) {
  let score = 20;
  score += Math.min(30, Math.max(0, valuation.estimatedProfit));
  score += Math.min(20, Math.max(0, valuation.roiPercent) / 3);
  score += identity.identityConfidence * 0.15;
  score += identity.authenticityConfidence * 0.1;
  score += identity.conditionConfidence * 0.1;
  if (recommendation === 'READY_TO_BUY') score += 10;
  if (recommendation === 'PASS') score -= 30;
  return Math.round(clamp(score, 0, 100));
}

function hardRejectReason(titleText: string, target: MarketplaceSearchTarget) {
  if (target.rejectAny?.some((term) => includesTerm(titleText, term))) return 'reject term';
  if (/\b(scam|deposit|financing|monthly|wanted|iso|looking for|parts only|broken|not working|repair|password locked|icloud locked)\b/.test(titleText)) {
    return 'hard risk term';
  }
  return undefined;
}

export function scoreMarketplaceListing(rawListing: MarketplaceRawListing, target: MarketplaceSearchTarget): MarketplaceScoredListing {
  const parsed = parseMarketplaceListing(rawListing.text);
  const combinedText = normalize(`${parsed.title} ${parsed.raw} ${rawListing.description ?? ''} ${rawListing.photoText ?? ''}`);
  const titleText = normalize(parsed.title);
  const riskFlags = new Set<string>();
  const minProfit = target.minProfit ?? 25;
  const minMargin = target.minMarginPercent ?? 40;

  function rejected(reason: string): MarketplaceScoredListing {
    const identity = genericIdentity(rawListing, target, parsed.title);
    const valuation = valuationFor(rawListing, target, parsed.price ?? 0, identity);
    return {
      query: target.query,
      lane: target.lane,
      title: parsed.title,
      price: parsed.price ?? 0,
      location: parsed.location,
      raw: parsed.raw,
      estimatedResale: valuation.expectedGrossResale,
      estimatedProfit: valuation.estimatedProfit,
      marginPercent: valuation.roiPercent,
      score: 0,
      decision: 'REJECTED',
      recommendation: 'PASS',
      identity,
      valuation,
      plainEnglishReasoning: [reason],
      riskFlags: [reason],
      warningFlags: [reason],
      rejectReason: reason,
      href: rawListing.href,
      img: rawListing.img,
    };
  }

  if (!parsed.price || !parsed.title) return rejected('missing price/title');
  if (!hasAny(combinedText, target.requireAny) || !hasAll(combinedText, target.requireAll)) return rejected('query mismatch');
  const hardReject = hardRejectReason(titleText, target);
  if (hardReject) return rejected(hardReject);
  if (parsed.price < target.minPrice) return rejected('placeholder price');
  if (parsed.price > target.maxPrice) return rejected('above max price');

  for (const term of target.riskAny ?? []) if (includesTerm(combinedText, term)) riskFlags.add(term);
  if (/\b(ships to you|shipping only)\b/.test(combinedText)) riskFlags.add('shipping');
  if (/\b(firm|trade|make offer|has to go|moving)\b/.test(combinedText)) riskFlags.add('negotiation/liquidity');
  if (/\b(stock photo|picture for reference|not actual)\b/.test(combinedText)) riskFlags.add('stock-photo-risk');

  const identity = isBatterySearch(target) ? classifyMilwaukeeBattery(rawListing, parsed.title) : genericIdentity(rawListing, target, parsed.title);
  const valuation = valuationFor(rawListing, target, parsed.price, identity);
  const recommendation = recommendationFor(identity, valuation, target, rawListing);
  const score = scoreFromEvaluation(identity, valuation, recommendation.recommendation);

  const decision =
    recommendation.decision === 'READY_TO_BUY' && score >= (target.readyScore ?? 75)
      ? 'READY_TO_BUY'
      : recommendation.decision === 'NEEDS_REVIEW' && score >= (target.reviewScore ?? 58)
        ? 'NEEDS_REVIEW'
        : recommendation.recommendation === 'PASS'
          ? 'WATCH'
          : 'NEEDS_REVIEW';

  return {
    query: target.query,
    lane: target.lane,
    title: parsed.title,
    price: parsed.price,
    location: parsed.location,
    raw: parsed.raw,
    estimatedResale: valuation.expectedGrossResale,
    estimatedProfit: valuation.estimatedProfit,
    marginPercent: valuation.roiPercent,
    score,
    decision,
    recommendation: recommendation.recommendation,
    identity,
    valuation,
    plainEnglishReasoning: [
      `${identity.identifiedProduct} evaluated at $${valuation.estimatedNetProceeds.toFixed(2)} net after fees/shipping/reserves`,
      ...recommendation.reasons,
    ],
    riskFlags: Array.from(new Set([...Array.from(riskFlags), ...recommendation.warnings])),
    warningFlags: recommendation.warnings,
    href: rawListing.href,
    img: rawListing.img,
  };
}

function dedupeKey(listing: MarketplaceScoredListing) {
  const url = listing.href?.split('?')[0];
  if (url) return `url:${url}`;
  const title = normalize(listing.title).replace(/\b(new|used|obo|firm)\b/g, '').trim();
  const image = listing.img ? listing.img.split('?')[0].slice(-80) : '';
  return [listing.location ?? '', title, listing.price, listing.identity.modelNumber ?? '', listing.identity.capacityAh ?? '', image].join('|');
}

export function scoreMarketplaceListings(rawListings: MarketplaceRawListing[], targets: MarketplaceSearchTarget[]) {
  const scored = rawListings.flatMap((listing) => targets.map((target) => scoreMarketplaceListing(listing, target)));
  const seen = new Set<string>();
  return scored
    .filter((listing) => listing.decision !== 'REJECTED')
    .filter((listing) => {
      const key = dedupeKey(listing);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        decisionRank(b.decision) - decisionRank(a.decision) ||
        b.score - a.score ||
        b.valuation.estimatedProfit - a.valuation.estimatedProfit
    );
}

function decisionRank(decision: MarketplaceDecision) {
  return { REJECTED: 0, WATCH: 1, NEEDS_REVIEW: 2, READY_TO_BUY: 3 }[decision];
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function fixtureComps(model = '48-11-1850'): MarketplaceSoldComp[] {
  return [
    { title: `Milwaukee ${model} M18 XC 5.0Ah Battery Genuine`, soldPrice: 142, shipping: 8, url: 'https://ebay.example/sold-1' },
    { title: `Genuine Milwaukee ${model} REDLITHIUM XC5.0 M18 Battery`, soldPrice: 144, shipping: 7, url: 'https://ebay.example/sold-2' },
    { title: `Milwaukee M18 5.0Ah OEM Battery ${model}`, soldPrice: 138, shipping: 9, url: 'https://ebay.example/sold-3' },
    { title: `Milwaukee ${model} 5.0Ah battery used tested`, soldPrice: 140, shipping: 8, url: 'https://ebay.example/sold-4' },
    { title: 'Milwaukee M18 drill kit with battery active listing', soldPrice: 200, isActive: true, url: 'https://ebay.example/active' },
    { title: 'For Milwaukee M18 compatible 5.0Ah battery replacement', soldPrice: 35, shipping: 6, url: 'https://ebay.example/mismatch' },
  ];
}

async function runSelfTest() {
  const targets = await loadMarketplaceTargets();
  const byQuery = new Map(targets.map((target) => [target.query, target]));

  const rtx3080 = byQuery.get('rtx 3080');
  const oled = byQuery.get('oled monitor');
  const tool = byQuery.get('milwaukee m18 battery');
  const radar = byQuery.get('uniden r7');
  const macbook = byQuery.get('macbook m1');
  const steamDeck = byQuery.get('steam deck oled');
  const xbox = byQuery.get('xbox series x');
  const elgato = byQuery.get('elgato hd60 x');
  const dji = byQuery.get('dji mini 3 pro');
  const sony = byQuery.get('sony a7 iii');
  if (!rtx3080 || !oled || !tool || !radar || !macbook || !steamDeck || !xbox || !elgato || !dji || !sony) {
    throw new Error('Missing expected Marketplace self-test targets');
  }

  assert(scoreMarketplaceListing({ text: '$275 $300 RTX 3080 Springfield, MO' }, rtx3080).decision !== 'REJECTED', 'Expected RTX 3080 candidate');
  assert(scoreMarketplaceListing({ text: '$275 EVGA GeForce RTX 3080 10GB Water Cooled GPU' }, rtx3080).decision === 'REJECTED', 'Expected custom loop RTX 3080 rejected');
  assert(scoreMarketplaceListing({ text: '$100 Acer Nitro 32 Gaming Monitor Jenks, OK' }, oled).decision === 'REJECTED', 'Expected non-OLED rejected');
  assert(scoreMarketplaceListing({ text: '$450 Samsung OLED QHD 360HZ MONITOR (27") Tulsa, OK' }, oled).decision !== 'REJECTED', 'Expected OLED candidate');
  assert(scoreMarketplaceListing({ text: '$250 Uniden r3 Wagoner, OK' }, radar).decision === 'REJECTED', 'Expected Uniden R3 rejected');
  assert(scoreMarketplaceListing({ text: '$350 MacBook Air M1 8GB 256GB Tulsa, OK' }, macbook).decision !== 'REJECTED', 'Expected M1 MacBook candidate');
  assert(scoreMarketplaceListing({ text: '$250 MacBook Pro Intel 2017 Tulsa, OK' }, macbook).decision === 'REJECTED', 'Expected Intel MacBook rejected');
  assert(scoreMarketplaceListing({ text: '$375 Steam Deck OLED 512GB Broken Arrow, OK' }, steamDeck).decision !== 'REJECTED', 'Expected Steam Deck OLED candidate');
  assert(scoreMarketplaceListing({ text: '$220 Xbox Series X with controller Tulsa, OK' }, xbox).decision !== 'REJECTED', 'Expected Xbox Series X candidate');
  assert(scoreMarketplaceListing({ text: '$70 Elgato HD60 X Capture Card Tulsa, OK' }, elgato).decision !== 'REJECTED', 'Expected Elgato HD60 X candidate');
  assert(scoreMarketplaceListing({ text: '$500 DJI Mini 3 Pro drone with controller Tulsa, OK' }, dji).decision !== 'REJECTED', 'Expected DJI Mini 3 Pro candidate');
  assert(scoreMarketplaceListing({ text: '$850 Sony A7 III body only Tulsa, OK' }, sony).decision !== 'REJECTED', 'Expected Sony A7 III candidate');

  const genuine = scoreMarketplaceListing(
    { text: '$35 Genuine Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery New Tulsa, OK', soldComps: fixtureComps() },
    tool
  );
  assert(genuine.recommendation === 'READY_TO_BUY', `Expected genuine battery ready, got ${genuine.recommendation}`);
  assert(genuine.identity.modelNumber === '48-11-1850', 'Expected exact Milwaukee model identification');
  assert(genuine.valuation.compsUsed.length >= 3, 'Expected exact sold comps to be stored');

  const aftermarket = scoreMarketplaceListing({ text: '$40 For Milwaukee M18 compatible replacement 5.0Ah battery Tulsa, OK', soldComps: fixtureComps() }, tool);
  assert(aftermarket.recommendation !== 'READY_TO_BUY', 'Expected aftermarket battery not ready');
  assert(aftermarket.riskFlags.some((flag) => flag.includes('aftermarket')), 'Expected aftermarket warning');

  const shell = scoreMarketplaceListing({ text: '$20 Milwaukee M18 battery shell case housing no cells Tulsa, OK' }, tool);
  assert(shell.recommendation === 'PASS', 'Expected empty battery shell pass');

  const chargerOnly = scoreMarketplaceListing({ text: '$40 Milwaukee M12 M18 rapid charger Tulsa, OK' }, tool);
  assert(chargerOnly.recommendation === 'PASS', 'Expected charger-only listing pass');

  const bundle = scoreMarketplaceListing(
    { text: '$70 Milwaukee M18 Brushless Drill with 6.0Ah Battery Glenpool, OK', soldComps: fixtureComps('48-11-1865') },
    tool
  );
  assert(bundle.recommendation !== 'READY_TO_BUY', 'Expected tool-and-battery bundle to require review');

  const twoPack = scoreMarketplaceListing(
    { text: '$95 Two pack Milwaukee 48-11-1850 M18 XC 5.0Ah Batteries genuine Tulsa, OK', soldComps: fixtureComps() },
    tool
  );
  assert(twoPack.identity.quantity === 2, 'Expected two-battery lot quantity');
  assert(twoPack.recommendation !== 'READY_TO_BUY' || twoPack.valuation.expectedGrossResale <= twoPack.valuation.conservativeMedianSoldValue * 2, 'Expected no quantity inflation beyond two exact units');

  const untested = scoreMarketplaceListing({ text: '$30 Milwaukee 48-11-1850 M18 battery untested as-is Tulsa, OK' }, tool);
  assert(untested.decision === 'REJECTED' || untested.recommendation === 'PASS', 'Expected untested battery rejected/pass');

  const misleading = scoreMarketplaceListing(
    {
      text: '$45 Milwaukee 48-11-1850 M18 XC5.0 Battery Tulsa, OK',
      photoText: 'photo label 48-11-1820 compact 2.0ah',
      soldComps: fixtureComps(),
    },
    tool
  );
  assert(misleading.recommendation !== 'READY_TO_BUY', 'Expected visible model mismatch to block ready');
  assert(misleading.warningFlags.includes('visible-model-mismatch'), 'Expected visible-model-mismatch warning');

  const duplicateA = { text: '$35 Genuine Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery New Tulsa, OK', href: 'https://facebook.example/item/1', soldComps: fixtureComps() };
  const duplicateB = { ...duplicateA, text: '$45 Milwaukee 48-11-1850 M18 XC5.0 Battery New Tulsa, OK' };
  assert(scoreMarketplaceListings([duplicateA, duplicateB], [tool]).length === 1, 'Expected duplicate Facebook listing dedupe');

  const mismatchedComps = scoreMarketplaceListing(
    {
      text: '$35 Genuine Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery New Tulsa, OK',
      soldComps: [
        { title: 'Milwaukee M18 drill kit with two batteries', soldPrice: 220, shipping: 20 },
        { title: 'For Milwaukee compatible battery active asking', soldPrice: 35, isActive: true },
        { title: 'Milwaukee charger only', soldPrice: 30, shipping: 8 },
      ],
    },
    tool
  );
  assert(mismatchedComps.valuation.compsUsed.length === 0, 'Expected mismatched/active eBay comps excluded');
  assert(mismatchedComps.recommendation !== 'READY_TO_BUY', 'Expected insufficient exact sold comps to block ready');

  console.log('facebook marketplace scorer self-test passed');
}

async function main() {
  if (SELF_TEST) {
    await runSelfTest();
    return;
  }

  const targets = await loadMarketplaceTargets();
  console.log(`loaded ${targets.length} facebook marketplace target(s)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
