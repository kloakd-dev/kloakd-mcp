import { describe, expect, it } from 'vitest';
import { clip, htmlToText, usageLine } from '../src/format.js';
import type { Usage } from 'kloakd-sdk';

const usage = (u: Partial<Usage>): Usage =>
  ({ tier: 'pro', allowed: true, reason: null, periodStart: null, periodEnd: null, gbUsed: 0, gbLimit: 10, gbRemaining: 10, gbPct: 0, topupGbRemaining: 0, byKindBytes: {}, periods: [], raw: {}, ...u }) as Usage;

describe('htmlToText', () => {
  it('drops scripts, styles and comments and decodes entities', () => {
    expect(htmlToText('<style>a{}</style><!-- c --><p>A&nbsp;&amp;&#66;&#x43;</p><script>bad()</script>')).toBe('A &BC');
  });
  it('puts blocks and list items on their own lines', () => {
    expect(htmlToText('<ul><li>one</li><li>two</li></ul><p>end</p>')).toBe('- one\n- two\n\nend');
  });
});

describe('clip', () => {
  it('leaves short text alone', () => expect(clip('abc', 10)).toBe('abc'));
});

describe('usageLine', () => {
  it('handles unlimited plans', () => {
    expect(usageLine(usage({ tier: 'enterprise', gbLimit: null, gbUsed: 3 }))).toBe('Kloakd plan: enterprise, 3.00 GB used this period.');
  });
  it('mentions top-ups', () => {
    expect(usageLine(usage({ gbUsed: 10, gbRemaining: 0, gbPct: 100, topupGbRemaining: 5 }))).toContain('plus 5.00 GB of top-ups');
  });
});
