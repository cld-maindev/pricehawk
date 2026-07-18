import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ArgusSlot = 'camera' | 'microsd' | 'mounting' | 'technic-electronics' | 'technic-parts' | 'future-phase';
export type ArgusMarketplace = 'facebook' | 'ebay';
export type ArgusLabel = 'BUY_CANDIDATE' | 'NEGOTIATE' | 'REVIEW' | 'PASS' | 'FUTURE_PHASE';

export type ArgusTarget = {
  id: string;
  priority: 1 | 2 | 3;
  slot: ArgusSlot;
  label: string;
  queries: string[];
  targetMin: number;
  targetMax: number;
};

export type ArgusRawListing = {
  marketplace: ArgusMarketplace;
  query?: string;
  text: string;
  href?: string;
  img?: string;
  seller?: string;
  location?: string;
  itemPrice?: number;
  shipping?: number;
  condition?: string;
  observedAt?: string;
};

export type ArgusScoredListing = {
  marketplace: ArgusMarketplace;
  targetId: string;
  slot: ArgusSlot;
  priority: number;
  title: string;
  url?: string;
  seller?: string;
  location?: string;
  itemPrice: number;
  shipping: number;
  totalPrice: number;
  condition: string;
  modelNumber?: string;
  includedAccessories: string[];
  photoEvidence: string[];
  featureEvidence: string[];
  missingReplacementCost: number;
  argusFitScore: number;
  confidence: number;
  label: ArgusLabel;
  reasons: string[];
  rejectionReasons: string[];
  sellerQuestions: string[];
  observedAt: string;
};

export type ArgusReport = {
  observedAt: string;
  scannedCount: number;
  candidates: ArgusScoredListing[];
  bestImmediateCamera?: ArgusScoredListing;
  bestMicroSd?: ArgusScoredListing;
  bestMountingMaterials?: ArgusScoredListing;
  bestTechnicElectronics?: ArgusScoredListing;
  bestTechnicBulkParts?: ArgusScoredListing;
  recommendedImmediateTotal: number;
  missingRequiredItems: string[];
  nearMatches: ArgusScoredListing[];
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TARGETS_FILE =
  process.env.PRICE_BOT_ARGUS_TARGETS_FILE || path.resolve(__dirname, '../../config/argus-procurement-searches.json');
const RAW_LISTINGS_FILE = process.env.PRICE_BOT_ARGUS_RAW_LISTINGS_FILE;
const REPORT_FILE = process.env.PRICE_BOT_ARGUS_REPORT_FILE;
const SELF_TEST = process.env.PRICE_BOT_ARGUS_SELF_TEST === 'true';

function normalize(text: string) {
  return text.toLowerCase().replace(/[^\w.$+-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function has(text: string, pattern: RegExp) {
  return pattern.test(normalize(text));
}

function money(value: number) {
  return `$${value.toFixed(2)}`;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function parsePrice(raw: string) {
  const match = raw.match(/\$\s*([0-9][0-9,]*(?:\.\d{2})?)/);
  return match ? Number.parseFloat(match[1].replace(/,/g, '')) : 0;
}

function parseTitle(raw: string) {
  let title = raw.replace(/\s+/g, ' ').trim();
  const ebayTitle = title.match(/^(.*?)(?:\s+Opens in a new window or tab\b)/i);
  if (ebayTitle) {
    return ebayTitle[1].replace(/^(new listing|great price|sponsored)\s*/i, '').trim();
  }
  const price = title.match(/\$\s*[0-9][0-9,]*(?:\.\d{2})?/);
  if (price?.index !== undefined) title = title.slice(price.index + price[0].length).trim();
  title = title.replace(/^(just listed|sponsored|sold|pending|opens in a new window or tab)\s+/i, '').trim();
  const location = title.match(/\b([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3},\s*(?:OK|MO|AR|KS|TX))\b\s*$/);
  if (location?.index !== undefined) title = title.slice(0, location.index).trim();
  return title || raw.slice(0, 120);
}

function parseLocation(raw: ArgusRawListing) {
  if (raw.location) return raw.location;
  const match = raw.text.match(/\b([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3},\s*(?:OK|MO|AR|KS|TX))\b\s*$/);
  return match?.[1];
}

function parseEbayShipping(raw: string) {
  if (/\bfree (?:delivery|shipping)\b/i.test(raw)) return 0;
  const match = raw.match(/\+\s*\$\s*([0-9][0-9,]*(?:\.\d{2})?)\s*(?:delivery|shipping)/i);
  return match ? Number.parseFloat(match[1].replace(/,/g, '')) : 0;
}

function conditionFromText(text: string, explicit?: string) {
  if (explicit) return explicit;
  if (has(text, /\b(new|brand new|sealed|unused)\b/)) return 'new';
  if (has(text, /\b(open box|like new)\b/)) return 'open-box';
  if (has(text, /\b(used|pre-owned)\b/)) return 'used';
  if (has(text, /\b(for parts|not working|water damaged|damaged|untested)\b/)) return 'bad';
  return 'unknown';
}

function inferCamera(text: string, totalPrice: number) {
  const n = normalize(text);
  const reasons: string[] = [];
  const reject: string[] = [];
  const questions: string[] = [];
  const features: string[] = [];
  const accessories: string[] = [];
  const photoEvidence: string[] = [];
  let score = 0;
  let confidence = 25;
  let modelNumber: string | undefined;
  let missingReplacementCost = 0;

  if (/\btapo\s*c500\b/.test(n)) {
    modelNumber = 'Tapo C500';
    score += 45;
    confidence += 40;
    features.push('known outdoor powered Wi-Fi camera class', 'microSD support expected', 'RTSP/ONVIF support expected');
  } else if (/\btapo\s*c520ws\b|\btapo\s*c520\b/.test(n)) {
    modelNumber = 'Tapo C520WS';
    score += 48;
    confidence += 42;
    features.push('known upgraded outdoor Wi-Fi camera class', 'microSD support expected', 'RTSP/ONVIF support expected', 'Ethernet likely');
  } else if (/\b(onvif|rtsp)\b/.test(n) && /\b(outdoor|weatherproof|ip66|ip65)\b/.test(n)) {
    score += 35;
    confidence += 25;
    features.push('listing states outdoor plus RTSP/ONVIF');
  }

  if (/\boutdoor|weatherproof|ip66|ip65\b/.test(n)) {
    score += 10;
    features.push('outdoor-rated evidence');
  }
  if (/\brtsp\b/.test(n)) {
    score += 12;
    features.push('RTSP stated');
  }
  if (/\bonvif\b/.test(n)) {
    score += 12;
    features.push('ONVIF stated');
  }
  if (/\bmicrosd|micro sd|sd card|local recording\b/.test(n)) {
    score += 10;
    features.push('local microSD/local recording stated');
  }
  if (/\bwifi|wi-fi|wireless\b/.test(n)) {
    score += 6;
    features.push('Wi-Fi stated');
  }
  if (/\bethernet|rj45|poe\b/.test(n)) {
    score += 5;
    features.push('Ethernet/PoE stated');
  }
  if (/\b(power adapter|adapter included|with power|plug|corded)\b/.test(n)) {
    score += 8;
    accessories.push('power adapter evidence');
  } else {
    missingReplacementCost += 10;
    questions.push('Confirm the proprietary power adapter is included or price a replacement.');
  }

  if (/\bbattery(?:-| )only|wire-free|solar only\b/.test(n)) reject.push('battery-only or wire-free camera');
  if (/\bring|blink|wyze|arlo|nest\b/.test(n) && !/\brtsp|onvif\b/.test(n)) reject.push('cloud-first camera without RTSP/ONVIF evidence');
  if (/\bsubscription|required subscription|cloud only|account locked|cannot reset|no reset\b/.test(n)) reject.push('cloud/account lock risk');
  if (/\bwater damaged|scratched lens|cloudy lens|for parts|not working|broken\b/.test(n)) reject.push('condition blocks camera deployment');
  if (!modelNumber && !/\brtsp\b/.test(n)) questions.push('Ask seller to confirm RTSP support.');
  if (!modelNumber && !/\bonvif\b/.test(n)) questions.push('Ask seller to confirm ONVIF support.');
  if (!/\bmicrosd|micro sd|sd card|local recording\b/.test(n) && !modelNumber) questions.push('Ask seller to confirm local microSD recording.');

  if (totalPrice < 30 || totalPrice > 70) reject.push('outside requested camera target bands');
  if (modelNumber) photoEvidence.push(`model text: ${modelNumber}`);

  return { score, confidence, modelNumber, features, accessories, photoEvidence, missingReplacementCost, reject, reasons, questions };
}

function inferMicroSd(text: string, totalPrice: number) {
  const n = normalize(text);
  const reject: string[] = [];
  const questions: string[] = [];
  const features: string[] = [];
  let score = 0;
  let confidence = 25;
  let modelNumber: string | undefined;
  const capacity = n.match(/\b(128|256|512)\s*gb\b/);

  if (capacity) {
    score += Number(capacity[1]) >= 256 ? 25 : 18;
    confidence += 25;
    modelNumber = `${capacity[1]}GB microSD`;
    features.push(`${capacity[1]}GB capacity`);
  }
  if (/\b(high endurance|max endurance|pro endurance|surveillance|industrial)\b/.test(n)) {
    score += 35;
    confidence += 25;
    features.push('endurance/surveillance line evidence');
  }
  if (/\b(sandisk|western digital|wd purple|samsung|kingston|lexar)\b/.test(n)) {
    score += 12;
    confidence += 12;
    features.push('recognizable storage brand');
  }
  if (!capacity || Number(capacity[1]) < 128) reject.push('below 128GB minimum or capacity missing');
  if (!/\b(high endurance|max endurance|pro endurance|surveillance|industrial)\b/.test(n)) reject.push('not clearly high-endurance');
  if (/\bgeneric|unbranded|fake|replica|lot of assorted|untested\b/.test(n)) reject.push('counterfeit/authenticity risk');
  if (totalPrice < 15 || totalPrice > 30) reject.push('outside microSD target price');
  questions.push('Verify sealed packaging and seller authenticity evidence before buying storage.');

  return { score, confidence, modelNumber, features, accessories: [], photoEvidence: [], missingReplacementCost: 0, reject, reasons: [], questions };
}

function inferMounting(text: string, totalPrice: number) {
  const n = normalize(text);
  const terms = [
    ['weatherproof box', /\b(weatherproof|outdoor|junction)\s+(?:electrical\s+)?box\b/],
    ['camera brackets', /\bcamera bracket|mounting bracket\b/],
    ['u-bolts', /\bu[- ]?bolt\b/],
    ['cable glands', /\bcable gland\b/],
    ['stainless hardware', /\bstainless|hardware|screws|bolts\b/],
    ['dish/antenna mount', /\bsatellite dish mount|antenna pole|mast\b/],
    ['small enclosure', /\benclosure|project box\b/],
  ] as const;
  const accessories = terms.filter(([, pattern]) => pattern.test(n)).map(([label]) => label);
  const reject: string[] = [];
  const questions: string[] = [];
  let score = accessories.length * 14;
  let confidence = accessories.length ? 45 + accessories.length * 8 : 20;
  if (/\blot|bundle|box of|assorted\b/.test(n)) score += 12;
  if (totalPrice < 10 || totalPrice > 25) reject.push('outside mounting-material target spend');
  if (accessories.length === 0) reject.push('no requested mounting/weatherproof material identified');
  questions.push('Confirm sizes fit camera mount and outdoor cable routing.');
  return { score, confidence, modelNumber: undefined, features: accessories, accessories, photoEvidence: [], missingReplacementCost: 0, reject, reasons: [], questions };
}

function inferTechnic(text: string, totalPrice: number, slot: ArgusSlot) {
  const n = normalize(text);
  const features: string[] = [];
  const accessories: string[] = [];
  const reject: string[] = [];
  const questions: string[] = [];
  let score = 0;
  let confidence = 25;
  let modelNumber: string | undefined;
  const hasHub = /\b88012|technic hub|control\+ hub|powered up hub|smart hub\b/.test(n);
  const motorMatches = n.match(/\b(?:motor|motors|88013|88014|88008|linear motor|l motor|xl motor)\b/g) ?? [];
  const hasTwoMotors = motorMatches.length >= 2 || /\b(?:two|2)\s+(?:compatible\s+)?motors\b/.test(n);
  const usefulParts = /\b(turntable|worm gear|bevel gear|gear|axle|frame|liftarm|pin|connector|beam)\b/.test(n);

  if (hasHub) {
    score += 35;
    confidence += 30;
    modelNumber = 'LEGO Technic Hub 88012 / Control+ hub';
    features.push('hub evidence');
  }
  if (hasTwoMotors) {
    score += 28;
    confidence += 20;
    features.push('two motor evidence');
  } else if (motorMatches.length > 0) {
    score += 12;
    features.push('motor evidence');
  }
  if (usefulParts) {
    score += slot === 'technic-parts' ? 35 : 15;
    confidence += 15;
    accessories.push('useful Technic structural/mechanical pieces');
  }
  if (/\bincomplete|missing body|no cosmetic|partial\b/.test(n)) features.push('incomplete cosmetic body acceptable');
  if (/\bbroken electronics|hub not working|motor not working|corrosion|battery leak\b/.test(n)) reject.push('electronics may not work');

  if (slot === 'technic-electronics' && !hasHub) reject.push('no confirmed Technic/Powered Up hub');
  if (slot === 'technic-electronics' && !hasTwoMotors) reject.push('two compatible motors not confirmed');
  if (slot === 'technic-parts' && !usefulParts) reject.push('no useful gears/axles/beams identified');
  if (slot === 'technic-electronics' && (totalPrice < 50 || totalPrice > 125)) reject.push('outside Technic electronics target range');
  if (slot === 'technic-parts' && totalPrice > 60) reject.push('bulk parts lot too expensive for bench filler');
  questions.push('Ask seller to confirm hub powers on and motors run.');
  return { score, confidence, modelNumber, features, accessories, photoEvidence: [], missingReplacementCost: 0, reject, reasons: [], questions };
}

function inferFuture(text: string) {
  const n = normalize(text);
  const matches = ['eap110', 'cpe210', 'solar', 'lifepo4', 'charge controller', 'rtl-sdr', 'water quality', 'thermal camera', 'raspberry pi', 'jetson'].filter((term) =>
    n.includes(term)
  );
  return {
    score: matches.length ? 60 : 0,
    confidence: matches.length ? 60 : 15,
    modelNumber: matches[0],
    features: matches,
    accessories: [],
    photoEvidence: [],
    missingReplacementCost: 0,
    reject: matches.length ? [] : ['not a future phase item'],
    reasons: ['watchlist only; do not buy yet'],
    questions: [],
  };
}

function queryMatches(raw: ArgusRawListing, target: ArgusTarget) {
  const text = normalize(`${raw.query ?? ''} ${raw.text}`);
  if (raw.query) return target.queries.some((query) => normalize(query) === normalize(raw.query ?? ''));
  if (target.slot === 'future-phase') return /(eap110|cpe210|solar|lifepo4|charge controller|rtl-sdr|water quality|thermal camera|raspberry pi|jetson)/.test(text);
  return target.queries.some((query) =>
    normalize(query)
      .split(' ')
      .filter((part) => part.length > 2)
      .some((part) => text.includes(part))
  );
}

export async function loadArgusTargets(file = DEFAULT_TARGETS_FILE): Promise<ArgusTarget[]> {
  const parsed = JSON.parse(await readFile(file, 'utf8')) as ArgusTarget[];
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error(`${file} must contain ARGUS targets`);
  return parsed;
}

export function scoreArgusListing(raw: ArgusRawListing, target: ArgusTarget): ArgusScoredListing {
  const text = raw.text;
  const title = parseTitle(text);
  const itemPrice = raw.itemPrice ?? parsePrice(text);
  const shipping = raw.shipping ?? (raw.marketplace === 'ebay' ? parseEbayShipping(text) : 0);
  const totalPrice = itemPrice + shipping;
  const condition = conditionFromText(text, raw.condition);
  const observedAt = raw.observedAt ?? new Date().toISOString();

  let inferred =
    target.slot === 'camera'
      ? inferCamera(text, totalPrice)
      : target.slot === 'microsd'
        ? inferMicroSd(text, totalPrice)
        : target.slot === 'mounting'
          ? inferMounting(text, totalPrice)
          : target.slot === 'technic-electronics' || target.slot === 'technic-parts'
            ? inferTechnic(text, totalPrice, target.slot)
            : inferFuture(text);

  const rejectionReasons = [...inferred.reject];
  const reasons = [...inferred.reasons];
  let score = inferred.score;
  let confidence = inferred.confidence;

  if (!queryMatches(raw, target)) rejectionReasons.push('query/target mismatch');
  if (/\b(account locked|cannot reset|for parts|water damaged|not working|untested)\b/i.test(text)) rejectionReasons.push('condition/access risk');
  if (totalPrice === 0) rejectionReasons.push('missing price');
  if (totalPrice >= target.targetMin && totalPrice <= target.targetMax) {
    score += 12;
    reasons.push(`inside target price ${money(target.targetMin)}-${money(target.targetMax)}`);
  } else {
    reasons.push(`outside target price ${money(target.targetMin)}-${money(target.targetMax)}`);
  }
  if (raw.marketplace === 'facebook') score += 4;
  if (condition === 'new' || condition === 'open-box') confidence += 5;
  if (condition === 'bad') rejectionReasons.push('bad condition');

  score = Math.round(clamp(score, 0, 100));
  confidence = Math.round(clamp(confidence, 0, 100));

  let label: ArgusLabel = 'REVIEW';
  if (target.priority === 3 || target.slot === 'future-phase') label = 'FUTURE_PHASE';
  else if (rejectionReasons.length > 0) label = score >= 55 && confidence >= 55 ? 'REVIEW' : 'PASS';
  else if (score >= 78 && confidence >= 70 && totalPrice <= target.targetMax) label = 'BUY_CANDIDATE';
  else if (score >= 60 && totalPrice <= target.targetMax + 15) label = 'NEGOTIATE';

  return {
    marketplace: raw.marketplace,
    targetId: target.id,
    slot: target.slot,
    priority: target.priority,
    title,
    url: raw.href,
    seller: raw.seller,
    location: parseLocation(raw),
    itemPrice,
    shipping,
    totalPrice,
    condition,
    modelNumber: inferred.modelNumber,
    includedAccessories: inferred.accessories,
    photoEvidence: inferred.photoEvidence,
    featureEvidence: inferred.features,
    missingReplacementCost: inferred.missingReplacementCost,
    argusFitScore: score,
    confidence,
    label,
    reasons,
    rejectionReasons,
    sellerQuestions: Array.from(new Set(inferred.questions)),
    observedAt,
  };
}

function dedupeKey(candidate: ArgusScoredListing) {
  const url = candidate.url?.split('?')[0];
  if (url) return `${candidate.marketplace}:${url}`;
  return [candidate.marketplace, normalize(candidate.title), candidate.totalPrice, candidate.modelNumber ?? '', candidate.location ?? ''].join('|');
}

export function scoreArgusListings(rawListings: ArgusRawListing[], targets: ArgusTarget[]) {
  const scored = rawListings.flatMap((raw) => targets.filter((target) => queryMatches(raw, target)).map((target) => scoreArgusListing(raw, target)));
  const seen = new Set<string>();
  return scored
    .filter((candidate) => {
      const key = dedupeKey(candidate);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => labelRank(b.label) - labelRank(a.label) || b.argusFitScore - a.argusFitScore || a.totalPrice - b.totalPrice);
}

function labelRank(label: ArgusLabel) {
  return { PASS: 0, FUTURE_PHASE: 1, REVIEW: 2, NEGOTIATE: 3, BUY_CANDIDATE: 4 }[label];
}

function bestFor(candidates: ArgusScoredListing[], slot: ArgusSlot) {
  return candidates.find((candidate) => candidate.slot === slot && candidate.label !== 'PASS' && candidate.label !== 'FUTURE_PHASE');
}

export function buildArgusReport(rawListings: ArgusRawListing[], targets: ArgusTarget[]): ArgusReport {
  const candidates = scoreArgusListings(rawListings, targets);
  const bestImmediateCamera = bestFor(candidates, 'camera');
  const bestMicroSd = bestFor(candidates, 'microsd');
  const bestMountingMaterials = bestFor(candidates, 'mounting');
  const bestTechnicElectronics = bestFor(candidates, 'technic-electronics');
  const bestTechnicBulkParts = bestFor(candidates, 'technic-parts');
  const recommendedImmediateTotal = [bestImmediateCamera, bestMicroSd, bestMountingMaterials]
    .filter((candidate): candidate is ArgusScoredListing => Boolean(candidate))
    .reduce((sum, candidate) => sum + candidate.totalPrice + candidate.missingReplacementCost, 0);
  const missingRequiredItems = [
    ['camera', bestImmediateCamera],
    ['high-endurance microSD card', bestMicroSd],
    ['mounting/weatherproof materials', bestMountingMaterials],
    ['Technic hub plus motors', bestTechnicElectronics],
    ['Technic bulk gears/axles/beams', bestTechnicBulkParts],
  ]
    .filter(([, candidate]) => !candidate)
    .map(([name]) => String(name));
  return {
    observedAt: new Date().toISOString(),
    scannedCount: rawListings.length,
    candidates,
    bestImmediateCamera,
    bestMicroSd,
    bestMountingMaterials,
    bestTechnicElectronics,
    bestTechnicBulkParts,
    recommendedImmediateTotal,
    missingRequiredItems,
    nearMatches: candidates.filter((candidate) => candidate.label === 'PASS' || candidate.label === 'REVIEW').slice(0, 20),
  };
}

function summarizeCandidate(candidate?: ArgusScoredListing) {
  if (!candidate) return 'None found';
  return `[${candidate.label}] ${candidate.title} (${candidate.marketplace}) total ${money(candidate.totalPrice)} score ${candidate.argusFitScore} conf ${candidate.confidence} url ${
    candidate.url ?? 'n/a'
  }`;
}

export function formatArgusReport(report: ArgusReport) {
  const lines = [
    `ARGUS procurement report (${report.observedAt})`,
    `Scanned ${report.scannedCount} raw listing(s); scored ${report.candidates.length} candidate match(es).`,
    '',
    `1. Best immediate camera option: ${summarizeCandidate(report.bestImmediateCamera)}`,
    `2. Best microSD option: ${summarizeCandidate(report.bestMicroSd)}`,
    `3. Best mounting-material lot: ${summarizeCandidate(report.bestMountingMaterials)}`,
    `4. Best Technic electronics bundle: ${summarizeCandidate(report.bestTechnicElectronics)}`,
    `5. Best Technic bulk-parts lot: ${summarizeCandidate(report.bestTechnicBulkParts)}`,
    `6. Recommended immediate setup total: ${money(report.recommendedImmediateTotal)}`,
    `7. Missing required items: ${report.missingRequiredItems.length ? report.missingRequiredItems.join(', ') : 'none'}`,
    '',
    'Seller questions:',
  ];
  const questions = Array.from(new Set(report.candidates.flatMap((candidate) => candidate.sellerQuestions))).slice(0, 12);
  lines.push(...(questions.length ? questions.map((question) => `- ${question}`) : ['- None']));
  lines.push('', 'Top candidates:');
  for (const candidate of report.candidates.filter((item) => item.label !== 'PASS').slice(0, 20)) {
    lines.push(
      `- [${candidate.label}] ${candidate.slot}: ${candidate.title} | total ${money(candidate.totalPrice)} | score ${candidate.argusFitScore} | reasons ${
        candidate.reasons.join('; ') || 'n/a'
      } | warnings ${candidate.rejectionReasons.join('; ') || 'none'} | ${candidate.url ?? 'no url'}`
    );
  }
  lines.push('', 'Rejected/near matches:');
  for (const candidate of report.nearMatches.slice(0, 12)) {
    lines.push(`- [${candidate.label}] ${candidate.title} | ${candidate.rejectionReasons.join('; ') || 'weak fit'} | ${candidate.url ?? 'no url'}`);
  }
  return lines.join('\n');
}

async function loadRawListings(file?: string) {
  if (!file) throw new Error('Set PRICE_BOT_ARGUS_RAW_LISTINGS_FILE to a JSON array of ARGUS raw listings');
  const parsed = JSON.parse(await readFile(file, 'utf8')) as ArgusRawListing[];
  if (!Array.isArray(parsed)) throw new Error(`${file} must contain a JSON array`);
  return parsed;
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

async function runSelfTest() {
  const targets = await loadArgusTargets();
  const camera = targets.find((target) => target.id === 'camera-basic');
  const microsd = targets.find((target) => target.id === 'microsd');
  const technic = targets.find((target) => target.id === 'technic-electronics');
  if (!camera || !microsd || !technic) throw new Error('Missing expected ARGUS targets');

  const tapo = scoreArgusListing({ marketplace: 'facebook', query: 'tapo c500', text: '$40 Tapo C500 outdoor WiFi camera with power adapter Tulsa, OK' }, camera);
  assert(tapo.label === 'BUY_CANDIDATE' || tapo.label === 'NEGOTIATE', `Expected Tapo C500 useful, got ${tapo.label}`);

  const ring = scoreArgusListing({ marketplace: 'facebook', query: 'outdoor rtsp onvif camera', text: '$35 Ring outdoor battery camera Tulsa, OK' }, camera);
  assert(ring.label === 'PASS', `Expected cloud/battery camera pass, got ${ring.label}`);

  const card = scoreArgusListing({ marketplace: 'ebay', query: '256gb high endurance microsd', text: 'Samsung Pro Endurance 256GB microSD card $24.99 Free shipping' }, microsd);
  assert(card.label === 'BUY_CANDIDATE' || card.label === 'NEGOTIATE', `Expected endurance microSD useful, got ${card.label}`);

  const fakeCard = scoreArgusListing({ marketplace: 'facebook', query: '128gb high endurance microsd', text: '$10 generic 512gb microsd untested Tulsa, OK' }, microsd);
  assert(fakeCard.label === 'PASS', `Expected fake/generic storage pass, got ${fakeCard.label}`);

  const lego = scoreArgusListing(
    { marketplace: 'facebook', query: 'LEGO Technic hub motor lot', text: '$70 LEGO Technic 88012 hub with two motors and gears Broken Arrow, OK' },
    technic
  );
  assert(lego.label === 'BUY_CANDIDATE' || lego.label === 'NEGOTIATE', `Expected Technic hub/motors useful, got ${lego.label}`);

  console.log('argus procurement scorer self-test passed');
}

async function main() {
  if (SELF_TEST) {
    await runSelfTest();
    return;
  }
  const targets = await loadArgusTargets();
  const rawListings = await loadRawListings(RAW_LISTINGS_FILE);
  const report = buildArgusReport(rawListings, targets);
  const formatted = formatArgusReport(report);
  if (REPORT_FILE) await writeFile(REPORT_FILE, `${formatted}\n`, 'utf8');
  console.log(formatted);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
