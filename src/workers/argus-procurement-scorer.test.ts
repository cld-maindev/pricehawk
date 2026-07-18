import { describe, expect, it } from 'vitest';
import { buildArgusReport, scoreArgusListing, type ArgusTarget } from './argus-procurement-scorer';

const camera: ArgusTarget = {
  id: 'camera-basic',
  priority: 1,
  slot: 'camera',
  label: 'First camera node',
  queries: ['tapo c500', 'outdoor rtsp onvif camera'],
  targetMin: 30,
  targetMax: 45,
};

const microsd: ArgusTarget = {
  id: 'microsd',
  priority: 1,
  slot: 'microsd',
  label: 'High-endurance microSD',
  queries: ['256gb high endurance microsd'],
  targetMin: 15,
  targetMax: 30,
};

const technic: ArgusTarget = {
  id: 'technic-electronics',
  priority: 2,
  slot: 'technic-electronics',
  label: 'Technic hub plus motors',
  queries: ['LEGO Technic hub motor lot'],
  targetMin: 50,
  targetMax: 75,
};

const future: ArgusTarget = {
  id: 'future-phase',
  priority: 3,
  slot: 'future-phase',
  label: 'Future ARGUS watchlist',
  queries: ['Raspberry Pi'],
  targetMin: 1,
  targetMax: 999,
};

describe('ARGUS procurement scoring', () => {
  it('promotes a Tapo C500-class camera only when the ARGUS requirements are supported', () => {
    const listing = scoreArgusListing(
      { marketplace: 'facebook', query: 'tapo c500', text: '$40 Tapo C500 outdoor WiFi camera with power adapter Tulsa, OK' },
      camera
    );

    expect(['BUY_CANDIDATE', 'NEGOTIATE']).toContain(listing.label);
    expect(listing.modelNumber).toBe('Tapo C500');
    expect(listing.totalPrice).toBe(40);
  });

  it('rejects cloud-first or battery-only cameras without RTSP/ONVIF evidence', () => {
    const listing = scoreArgusListing({ marketplace: 'facebook', query: 'outdoor rtsp onvif camera', text: '$35 Ring outdoor battery camera Tulsa, OK' }, camera);

    expect(listing.label).toBe('PASS');
    expect(listing.rejectionReasons.join(' ')).toMatch(/battery|cloud/i);
  });

  it('includes eBay shipping in total acquisition cost', () => {
    const listing = scoreArgusListing(
      { marketplace: 'ebay', query: '256gb high endurance microsd', text: 'Samsung Pro Endurance 256GB microSD card $21.99 +$4.25 shipping' },
      microsd
    );

    expect(listing.itemPrice).toBe(21.99);
    expect(listing.shipping).toBe(4.25);
    expect(listing.totalPrice).toBe(26.24);
    expect(['BUY_CANDIDATE', 'NEGOTIATE']).toContain(listing.label);
  });

  it('passes generic or suspicious storage even if the capacity is high', () => {
    const listing = scoreArgusListing({ marketplace: 'facebook', query: '256gb high endurance microsd', text: '$10 generic 512GB microSD untested Tulsa, OK' }, microsd);

    expect(listing.label).toBe('PASS');
    expect(listing.rejectionReasons.join(' ')).toMatch(/endurance|authenticity|condition/i);
  });

  it('requires both a Technic hub and motors for the electronics bundle', () => {
    const listing = scoreArgusListing(
      { marketplace: 'facebook', query: 'LEGO Technic hub motor lot', text: '$70 LEGO Technic 88012 hub with two motors and gears Broken Arrow, OK' },
      technic
    );

    expect(['BUY_CANDIDATE', 'NEGOTIATE']).toContain(listing.label);
    expect(listing.modelNumber).toContain('Technic Hub');
  });

  it('labels priority-three items as FUTURE_PHASE even when they look useful', () => {
    const listing = scoreArgusListing({ marketplace: 'facebook', query: 'Raspberry Pi', text: '$45 Raspberry Pi 5 Tulsa, OK' }, future);

    expect(listing.label).toBe('FUTURE_PHASE');
  });

  it('builds a ranked procurement report with missing required slots', () => {
    const report = buildArgusReport(
      [
        { marketplace: 'facebook', query: 'tapo c500', text: '$40 Tapo C500 outdoor WiFi camera with power adapter Tulsa, OK' },
        { marketplace: 'ebay', query: '256gb high endurance microsd', text: 'Samsung Pro Endurance 256GB microSD card $21.99 Free shipping' },
      ],
      [camera, microsd, technic]
    );

    expect(report.bestImmediateCamera?.slot).toBe('camera');
    expect(report.bestMicroSd?.slot).toBe('microsd');
    expect(report.missingRequiredItems).toContain('Technic hub plus motors');
  });
});
