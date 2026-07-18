import { describe, expect, it } from 'vitest';
import {
  scoreMarketplaceListing,
  scoreMarketplaceListings,
  type MarketplaceSearchTarget,
  type MarketplaceSoldComp,
} from './facebook-marketplace-scorer';

const milwaukeeBatteryTarget: MarketplaceSearchTarget = {
  query: 'milwaukee m18 battery',
  lane: 'tool',
  requireAll: ['milwaukee', 'm18'],
  rejectAny: ['reconditioned', 'recovered', 'cells replaced', 'dead', 'not charging'],
  riskAny: ['used', 'each', 'ships to you'],
  minPrice: 35,
  maxPrice: 90,
  estimatedResale: 150,
  minProfit: 45,
  minMarginPercent: 45,
  readyScore: 75,
  reviewScore: 58,
};

function exactSoldComps(model = '48-11-1850'): MarketplaceSoldComp[] {
  return [
    { title: `Milwaukee ${model} M18 XC 5.0Ah Battery Genuine`, soldPrice: 142, shipping: 8, url: 'https://ebay.example/sold-1' },
    { title: `Genuine Milwaukee ${model} REDLITHIUM XC5.0 M18 Battery`, soldPrice: 144, shipping: 7, url: 'https://ebay.example/sold-2' },
    { title: `Milwaukee M18 5.0Ah OEM Battery ${model}`, soldPrice: 138, shipping: 9, url: 'https://ebay.example/sold-3' },
    { title: `Milwaukee ${model} 5.0Ah battery used tested`, soldPrice: 140, shipping: 8, url: 'https://ebay.example/sold-4' },
  ];
}

describe('facebook marketplace Milwaukee battery scoring', () => {
  it('allows READY_TO_BUY only for a strongly identified genuine OEM battery with exact sold comps', () => {
    const listing = scoreMarketplaceListing(
      { text: '$35 Genuine Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery New Tulsa, OK', soldComps: exactSoldComps() },
      milwaukeeBatteryTarget
    );

    expect(listing.recommendation).toBe('READY_TO_BUY');
    expect(listing.identity.modelNumber).toBe('48-11-1850');
    expect(listing.identity.platform).toBe('M18');
    expect(listing.identity.capacityAh).toBe(5);
    expect(listing.valuation.compsUsed).toHaveLength(4);
    expect(listing.valuation.estimatedProfit).toBeGreaterThanOrEqual(45);
    expect(listing.valuation.roiPercent).toBeGreaterThanOrEqual(45);
  });

  it.each([
    ['$40 For Milwaukee M18 compatible replacement 5.0Ah battery Tulsa, OK', 'aftermarket compatible battery'],
    ['$35 Milwaukee M18 battery shell case housing no cells Tulsa, OK', 'empty battery shell'],
    ['$40 Milwaukee M12 M18 rapid charger Tulsa, OK', 'charger-only listing'],
    ['$30 Milwaukee 48-11-1850 M18 battery untested as-is Tulsa, OK', 'untested battery'],
  ])('does not promote %s (%s)', (text) => {
    const listing = scoreMarketplaceListing({ text, soldComps: exactSoldComps() }, milwaukeeBatteryTarget);

    expect(listing.recommendation).not.toBe('READY_TO_BUY');
  });

  it('requires review for a tool-and-battery bundle instead of valuing it as a clean battery', () => {
    const listing = scoreMarketplaceListing(
      { text: '$70 Milwaukee M18 Brushless Drill with 6.0Ah Battery Glenpool, OK', soldComps: exactSoldComps('48-11-1865') },
      milwaukeeBatteryTarget
    );

    expect(listing.recommendation).not.toBe('READY_TO_BUY');
    expect(listing.identity.batteryKind).toBe('tool_bundle');
  });

  it('tracks quantity for a two-battery lot without guessing extra units', () => {
    const listing = scoreMarketplaceListing(
      { text: '$95 Two pack Milwaukee 48-11-1850 M18 XC 5.0Ah Batteries genuine Tulsa, OK', soldComps: exactSoldComps() },
      milwaukeeBatteryTarget
    );

    expect(listing.identity.quantity).toBe(2);
    expect(listing.valuation.expectedGrossResale).toBeLessThanOrEqual(listing.valuation.conservativeMedianSoldValue * 2);
  });

  it('blocks READY_TO_BUY when visible photo text contradicts the title model', () => {
    const listing = scoreMarketplaceListing(
      {
        text: '$35 Milwaukee 48-11-1850 M18 XC5.0 Battery Tulsa, OK',
        photoText: 'photo label 48-11-1820 compact 2.0ah',
        soldComps: exactSoldComps(),
      },
      milwaukeeBatteryTarget
    );

    expect(listing.recommendation).not.toBe('READY_TO_BUY');
    expect(listing.warningFlags).toContain('visible-model-mismatch');
  });

  it('deduplicates repeated Facebook listings by canonical URL', () => {
    const duplicateA = {
      text: '$35 Genuine Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery New Tulsa, OK',
      href: 'https://facebook.example/item/1',
      soldComps: exactSoldComps(),
    };
    const duplicateB = { ...duplicateA, text: '$35 Milwaukee 48-11-1850 M18 XC5.0 Battery New Tulsa, OK' };

    expect(scoreMarketplaceListings([duplicateA, duplicateB], [milwaukeeBatteryTarget])).toHaveLength(1);
  });

  it('uses exact sold comps and excludes mismatched active or bundled eBay listings', () => {
    const listing = scoreMarketplaceListing(
      {
        text: '$35 Genuine Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery New Tulsa, OK',
        soldComps: [
          { title: 'Milwaukee M18 drill kit with two batteries', soldPrice: 220, shipping: 20 },
          { title: 'For Milwaukee compatible battery active asking', soldPrice: 35, isActive: true },
          { title: 'Milwaukee charger only', soldPrice: 30, shipping: 8 },
        ],
      },
      milwaukeeBatteryTarget
    );

    expect(listing.valuation.compsUsed).toHaveLength(0);
    expect(listing.recommendation).not.toBe('READY_TO_BUY');
    expect(listing.warningFlags).toContain('insufficient-exact-sold-comps');
  });
});
