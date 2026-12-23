/**
 * Result of the annual-upsell comparison A/B test (Nov 19 to Dec 22, 2026):
 * the comparison is shown open on arrival, for everyone.
 *
 * Upgrades were level (16 of 399 payers open, 16 of 402 closed), and more people
 * picked the annual plan on the open screen (29 vs 19 of 485 each).
 *
 * The test name and arm are still sent with the exposure event, because the daily
 * upgrade report counts on it.
 *
 * `?compare=control` still previews the old collapsed version.
 */
export type AnnualCompareArm = 'control' | 'open';

export const ANNUAL_COMPARE_TEST = 'annual_compare_open_2026_11';

export function annualCompareArm(override?: string | null): AnnualCompareArm {
  return override === 'control' ? 'control' : 'open';
}
