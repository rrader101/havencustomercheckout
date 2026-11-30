import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { usePostHog } from 'posthog-js/react';
import NotFound from '@/pages/NotFound';
import {
  Deal,
  fetchDealsData,
  isNetworkError,
  NetworkError,
  saveAddress,
} from '@/services/api';
import { CheckoutEventProperties, CheckoutEvents, getTimestamp } from '@/lib/analytics';
import { recordCheckoutMount, type CrashLoopSignal } from '@/lib/crashReloadDetector';
import { isAddonOffered } from '@/lib/addons';
import { safeGetItem, safeSetItem } from '@/lib/safeStorage';
import { Checkbox } from '@/components/ui/check-box';

import DetailsStep from './new-checkout/ShippingDetails';
import AddonsStep from './new-checkout/AddOnsSection';
import PaymentStep from './new-checkout/PaymentSection';
import AnnualUpsell from './new-checkout/AnnualUpsell';
import { ANNUAL_PLACEMENT_COPY, annualPlacementOf } from '@/lib/annualPlacement';
import { ANNUAL_COMPARE_TEST, annualCompareArm } from '@/lib/annualCompareTest';
import {
  AddonLayout,
  CheckoutFormData,
  CheckoutStep,
  CheckoutTheme,
  EnrichedAddon,
  Icon,
  PaymentFields,
  ShippingData,
  ANNUAL_UPFRONT_DISCOUNT,
  annualUpfrontTotal,
  enrichAddon,
  fmt,
  money,
  normalizeCountry,
  parseNumber,
  readLayout,
  readTheme,
  splitCents,
  validStep,
} from './new-checkout/shared';
import './checkout-redesign.css';

/**
 * The orchestrator for the redesigned checkout. Owns the data fetch,
 * the form state, the analytics, and step routing. Each of the three
 * step UIs lives in its own file under ./new-checkout:
 *
 *   - DetailsStep   → ./new-checkout/ShippingDetails
 *   - AddonsStep    → ./new-checkout/AddOnsSection
 *   - PaymentStep   → ./new-checkout/PaymentSection
 *
 * Topbar, Stepper, and OrderSummary stay co-located here because they
 * frame the steps rather than belonging to any one of them.
 */

// ─── Topbar / Stepper ────────────────────────────────────────────────────

function Topbar() {
  return (
    <div className="hc-topbar">
      <img className="hc-wordmark" src="/logo-final.png" alt="Haven Lifestyles" />
      <div className="hc-meta">
        <Icon.Lock /> Secure checkout
      </div>
    </div>
  );
}

function Stepper({
  currentStep,
  onJump,
}: {
  currentStep: CheckoutStep;
  onJump: (step: CheckoutStep) => void;
}) {
  const steps = [
    { id: 'shipping' as const, label: 'Details' },
    { id: 'addons' as const, label: 'Customize' },
    { id: 'payment' as const, label: 'Pay' },
  ];
  const currentIndex = Math.max(0, steps.findIndex((step) => step.id === currentStep));

  return (
    <div className="hc-stepper">
      {steps.map((step, index) => {
        const done = index < currentIndex;
        const active = index === currentIndex;
        return (
          <React.Fragment key={step.id}>
            {index > 0 && <div className={`hc-step-divider ${index <= currentIndex ? 'lit' : ''}`} />}
            <button
              type="button"
              className={`hc-step ${active ? 'active' : ''} ${done ? 'done' : ''}`}
              onClick={() => (done || active) && onJump(step.id)}
            >
              <span className="hc-pip">{done ? <Icon.Check /> : index + 1}</span>
              <span>{step.label}</span>
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}

// ─── Order summary (right-hand column on addons + payment) ───────────────

function OrderSummary({
  deal,
  addons,
  selected,
  invoices,
  invoiceSelection,
  onInvoiceToggle,
  subtotal,
  total,
  currency,
  summaryNudge,
  isPayStep,
  payUpfront,
  onAddNudge,
  onToggleAnnual,
  onToggleUpfront,
  onRemove,
}: {
  deal: Deal;
  addons: EnrichedAddon[];
  selected: Record<string, boolean>;
  invoices: Deal['invoices'];
  invoiceSelection: Record<string, boolean>;
  onInvoiceToggle: (id: string, selected: boolean) => void;
  subtotal: number;
  total: number;
  currency: string;
  summaryNudge: boolean;
  isPayStep: boolean;
  payUpfront: boolean;
  onAddNudge: (id: string) => void;
  onToggleAnnual: () => void;
  onToggleUpfront: () => void;
  onRemove: (id: string) => void;
}) {
  const selectedAddons = addons.filter((addon) => selected[addon.id]);
  const annual = addons.find((addon) => addon.subscription);
  const annualSelected = !!annual && !!selected[annual.id];
  const annualMonths = annual?.source.total_months ?? 12;
  const processingFee = Math.max(0, total - subtotal);
  const [dollars, cents] = splitCents(total);
  const productName = deal.deal_products?.[0]?.name || deal.name || 'Placement';
  const issueLine = deal.invoices?.[0]?.invoice_num || deal.issue || deal.type;
  const nudgeAddon = addons.find((addon) => !addon.subscription && !selected[addon.id]);
  const visibleInvoices = invoices?.filter((invoice) => invoice.status !== 'Paid') || [];
  // The invoice line the subscription pays for — shown as "in subscription".
  const swap = getInvoiceSwap(deal, selected);

  // New-subscription deals (no active sub yet) carry plan details from
  // Salesforce — monthly price, contract length, term, agreement status.
  // The legacy checkout surfaced these in its order summary; mirror them here
  // so the customer can see what they're subscribing to before paying.
  const isNewSubscription = deal.type === 'Subscription' && !deal.has_active_subscription;

  return (
    <aside className="hc-summary" data-screen-label="Order Summary">
      <h3>Order summary</h3>

      <div className="hc-product-head">
        <div className="hc-product-name">{productName}</div>
        {issueLine && <div className="hc-product-issue">{issueLine}</div>}
      </div>

      {isNewSubscription && (
        <div className="hc-sub-details">
          <div className="hc-line muted">
            <span className="hc-lbl">Deal type</span>
            <span>{deal.type}</span>
          </div>
          <div className="hc-line muted">
            <span className="hc-lbl">Monthly payment</span>
            <span>
              {money(parseNumber(deal.monthly_subscription_price), currency)}
              <span className="hc-per-mo">/mo</span>
            </span>
          </div>
          {deal.contract_length && (
            <div className="hc-line muted">
              <span className="hc-lbl">Contract length</span>
              <span>{deal.contract_length}</span>
            </div>
          )}
          {deal.subscription_term && (
            <div className="hc-line muted">
              <span className="hc-lbl">Subscription term</span>
              <span>{deal.subscription_term}</span>
            </div>
          )}
          {deal.agreement_status && (
            <div className="hc-line muted">
              <span className="hc-lbl">Agreement status</span>
              <span>{deal.agreement_status}</span>
            </div>
          )}
        </div>
      )}

      {visibleInvoices.length === 0 && !isNewSubscription && (
        <div className="hc-summary-empty" data-screen-label="No invoices">
          <span className="hc-summary-empty-icon"><Icon.Receipt /></span>
          <p className="hc-summary-empty-title">No invoices available</p>
          <p className="hc-summary-empty-sub">Check back later for new invoices</p>
        </div>
      )}

      {visibleInvoices.length > 0 && (
        <div className="hc-invoice-list">
          {visibleInvoices.map((invoice) => {
            const id = invoice.id.toString();
            const checked = !!invoiceSelection[id];
            const products = invoice.invoice_products || [];
            // Only break the invoice down per product when it has more than one.
            const showBreakdown = products.length > 1;
            const adjusted = adjustedInvoiceAmount(invoice, swap);
            const swappedIndex = swappedLineIndex(invoice, swap);
            const reduced = adjusted < parseNumber(invoice.amount);
            return (
              <div key={invoice.id} className="hc-summary-invoice">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(value) => onInvoiceToggle(id, value === true)}
                  aria-label={invoice.invoice_num || 'Invoice'}
                />
                <span>
                  <strong>{invoice.invoice_num || 'Invoice'}</strong>
                  <small>{invoice.status}</small>
                  {showBreakdown && (
                    <ul className="hc-invoice-products">
                      {products.map((product, idx) => {
                        const replaced = idx === swappedIndex;
                        return (
                          <li key={`${id}-${idx}`} className={replaced ? 'replaced' : undefined}>
                            <span>{product.name}</span>
                            <span>
                              {money(parseNumber(product.price), currency)}
                              {replaced && <em> · in subscription</em>}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </span>
                <b>
                  {reduced && <s className="hc-invoice-was">{money(parseNumber(invoice.amount), currency)}</s>}
                  {money(adjusted, currency)}
                </b>
              </div>
            );
          })}
        </div>
      )}

      {selectedAddons.map((addon) => {
        const months = addon.source.total_months ?? 12;
        const upfront = addon.subscription && payUpfront;
        const lineAmount = upfront ? annualUpfrontTotal(addon.price, months) : addon.price;
        return (
        <div key={addon.id} className="hc-summary-addon">
          <div className="hc-line add-on">
            <span className="hc-lbl">
              {addon.title}
              {addon.subscription && (
                <span className="hc-line-sub">{upfront ? `billed once · ${months} months` : 'billed monthly'}</span>
              )}
              <button className="hc-line-remove" onClick={() => onRemove(addon.id)}>
                Remove
              </button>
            </span>
            <span>
              {money(lineAmount, currency)}
              {addon.subscription && !upfront && <span className="hc-per-mo">/mo</span>}
            </span>
          </div>
          {addon.tags.length > 0 && (
            <ul className="hc-summary-checklist">
              {addon.tags.slice(0, 6).map((item) => (
                <li key={item}>
                  <span className="hc-mini-check">
                    <Icon.Check />
                  </span>
                  {item}
                </li>
              ))}
            </ul>
          )}
        </div>
        );
      })}

      {!annualSelected && isPayStep && annual && (
        <button type="button" className="hc-annual-switch" onClick={onToggleAnnual} aria-pressed="false">
          <span className="hc-cb" />
          <span className="hc-annual-switch-body">
            <strong>Pay Just {money(annual.price, currency)} Today</strong>
            <span className="hc-annual-switch-sub">
              The HAVEN Annual Partnership reserves your {annual.placementPhrase || 'ad'} in all 8 issues plus continuous digital promotion.
            </span>
            {annual.pitchBullets && (
              <span className="hc-annual-switch-checks">
                {annual.pitchBullets.map((item) => (
                  <span key={item} className="hc-mini-check-row">
                    <span className="hc-mini-check">
                      <Icon.Check />
                    </span>
                    {item}
                  </span>
                ))}
              </span>
            )}
          </span>
        </button>
      )}

      {annualSelected && isPayStep && annual && (
        <button
          type="button"
          className={`hc-annual-switch hc-upfront-toggle ${payUpfront ? 'checked' : ''}`}
          onClick={onToggleUpfront}
          aria-pressed={payUpfront}
        >
          <span className="hc-cb" />
          <span className="hc-annual-switch-body">
            <strong>Pay it all upfront for {money(ANNUAL_UPFRONT_DISCOUNT, currency)} off</strong>
            <span className="hc-annual-switch-sub">
              {payUpfront
                ? `One charge of ${money(annualUpfrontTotal(annual.price, annualMonths), currency)} for all ${annualMonths} months.`
                : `Pay ${money(annualUpfrontTotal(annual.price, annualMonths), currency)} once instead of ${money(annual.price, currency)}/mo for ${annualMonths} months.`}
            </span>
          </span>
        </button>
      )}

      {/*
       * Only render this divider when we actually have content between the
       * head/invoice block and the totals. Otherwise the bottom border on
       * .hc-product-head (or .hc-invoice-list) already separates the totals,
       * and adding a second rule below it creates an empty gap.
       */}
      {subtotal > 0 ? (
        <>
          {(selectedAddons.length > 0 || (!annualSelected && isPayStep && annual)) && (
            <div className="hc-divider" />
          )}
          <div className="hc-line muted">
            <span className="hc-lbl">Subtotal</span>
            <span>{money(subtotal, currency)}</span>
          </div>
          <div className="hc-line muted">
            <span className="hc-lbl">Processing</span>
            <span>{processingFee > 0 ? money(processingFee, currency) : '$0'}</span>
          </div>

          <div className="hc-total">
            <span className="hc-lbl">Total</span>
            <span className="hc-amount">
              ${fmt(dollars)}
              <span className="hc-cents">.{cents}</span>
            </span>
          </div>
        </>
      ) : (
        // Nothing payable yet (no unpaid invoices and no add-ons selected) —
        // mirror the old PaymentForm, which hid the totals and prompted for add-ons
        // instead of showing a phantom price.
        <p className="hc-summary-hint">Select add-ons to see pricing</p>
      )}

      {summaryNudge && nudgeAddon && (
        <div className="hc-nudge">
          <span className="hc-nudge-icon"><Icon.Plus /></span>
          <div className="hc-nudge-body">
            <span className="hc-nudge-lead">
              Add <strong>{nudgeAddon.title}</strong> for {money(nudgeAddon.price, currency)}
            </span>
            <span className="hc-nudge-proof">{nudgeAddon.socialProof || 'Popular with agents in your area'}</span>
            <button onClick={() => onAddNudge(nudgeAddon.id)}>Add to order</button>
          </div>
        </div>
      )}

      <div className="hc-footnote">
        Charged at confirmation. Placement is held while we send proofs. Receipts are emailed automatically.
      </div>
    </aside>
  );
}

// ─── Local helpers used only by the orchestrator ─────────────────────────

const emptyFormData: CheckoutFormData = {
  shipping: {
    name: '',
    email: '',
    streetAddress: '',
    city: '',
    state: '',
    country: '',
    zipCode: '',
  },
  addOns: {},
  invoices: {},
  payment: {
    method: 'card',
  },
};

// Product names the customer is subscribing to (selected Subscription add-ons).
// Matched against invoice line-items so the subscribed product's price can be
// excluded from the invoice charge — it's billed as the subscription instead.
const getSubscribedProductNames = (deal: Deal, addOns: Record<string, boolean>): string[] =>
  (deal.add_ons || [])
    .filter((a) => addOns[a.id.toString()] && a.type === 'Subscription' && a.product_name)
    .map((a) => a.product_name.toLowerCase().trim());

export const invoiceProductIsSubscribed = (productName: string, subscribedNames: string[]): boolean => {
  const p = (productName || '').toLowerCase().trim();
  return subscribedNames.some((n) => n !== '' && (p.includes(n) || n.includes(p)));
};

// Salesforce "Manually Created Invoice" quotes carry an "MCI" suffix on their number
// (e.g. LA-091426Y143770MCI). They bill extras sales added on top of the placement.
const isManuallyCreatedInvoice = (invoice: Deal['invoices'][number]): boolean =>
  (invoice.invoice_num || '').toUpperCase().endsWith('MCI');

// The invoice line the subscription pays for instead, so it isn't charged twice.
// Mirrors PaymentController::createSubscription, so the page shows what the card
// is actually charged:
//  - switching a product to monthly (subscription add-on) → that product's line;
//  - a Subscription deal starting its subscription → the deal's own placement
//    (its first product), but never on a manually created invoice, whose lines
//    are extras billed in full.
interface InvoiceSwap {
  names: string[];
  keepManualInvoices: boolean;
}

const getInvoiceSwap = (deal: Deal, addOns: Record<string, boolean>): InvoiceSwap => {
  const subscribedNames = getSubscribedProductNames(deal, addOns);
  if (deal.type === 'Subscription') {
    // Starting the subscription, or changing its plan (one page → two page):
    // the backend takes the deal's own placement off its auto invoices. Already
    // subscribed and just paying invoices: they're charged as they are.
    const startingOrUpgrading = !deal.has_active_subscription || subscribedNames.length > 0;
    const placement = (deal.deal_products?.[0]?.name || '').toLowerCase().trim();
    return { names: startingOrUpgrading && placement ? [placement] : [], keepManualInvoices: true };
  }
  return { names: subscribedNames, keepManualInvoices: false };
};

// Index of the line that comes off this invoice, or -1. Like the backend, only the
// first matching line comes off.
const swappedLineIndex = (invoice: Deal['invoices'][number], swap: InvoiceSwap): number => {
  if (!swap.names.length || (swap.keepManualInvoices && isManuallyCreatedInvoice(invoice))) return -1;
  return (invoice.invoice_products || []).findIndex((p) => invoiceProductIsSubscribed(p.name, swap.names));
};

// An invoice's billable amount once the line the subscription pays for is removed.
// Single-product invoice → 0 when that product is the subscribed one;
// multi-product invoice → only that product's price is subtracted.
const adjustedInvoiceAmount = (invoice: Deal['invoices'][number], swap: InvoiceSwap): number => {
  const amount = parseNumber(invoice.amount);
  const index = swappedLineIndex(invoice, swap);
  if (index < 0) return amount;
  return Math.max(0, amount - parseNumber(invoice.invoice_products[index].price));
};

// Deal types the backend charges as a plain invoice payment (createOneTimePayment):
// everything except a Subscription deal. BOGO and Contract used to fall through to
// the deal amount with no processing fee, so the page showed less than the charge.
const paysByInvoice = (type: string): boolean => type === 'One Time' || type === 'BOGO' || type === 'Contract';

// The processing fee exactly as the backend computes it: round(amount × rate, 2)
// in PHP. PHP pre-rounds to 15 significant digits, so 275 × 0.029 (7.9749999… in
// floating point) becomes 7.98 there; plain JS rounding would show 7.97.
const backendProcessingFee = (amount: number, rate: number): number =>
  Math.round(Number((amount * rate * 100).toPrecision(15))) / 100;

const getSelectedInvoiceTotal = (deal: Deal, invoices: Record<string, boolean>, swap: InvoiceSwap) => {
  if (!deal.invoices?.length) return 0;
  return deal.invoices
    .filter((invoice) => invoices[invoice.id.toString()] && invoice.status !== 'Paid')
    .reduce((sum, invoice) => sum + adjustedInvoiceAmount(invoice, swap), 0);
};

// ─── Main component ──────────────────────────────────────────────────────

interface RedesignedPaymentFormProps {
  defaultLayout?: AddonLayout;
  defaultTheme?: CheckoutTheme;
  defaultSocialProof?: boolean;
  defaultSummaryNudge?: boolean;
  // Express mode: a single-step, invoice-only checkout. No Details/Customize
  // steps, no add-ons — just pay the outstanding one-time invoices and done.
  express?: boolean;
}

export default function RedesignedPaymentForm({
  defaultLayout = 'bundle',
  defaultTheme = 'modern',
  defaultSocialProof = false,
  defaultSummaryNudge = true,
  express = false,
}: RedesignedPaymentFormProps = {}) {
  const { dealId } = useParams<{ dealId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const layout = readLayout(searchParams.get('layout'), defaultLayout);
  const theme = readTheme(searchParams.get('theme'), defaultTheme);
  const anchorPricing = searchParams.get('anchorPricing') !== 'false';
  const socialProof = searchParams.has('socialProof') ? searchParams.get('socialProof') === 'true' : defaultSocialProof;
  const summaryNudge = searchParams.has('summaryNudge') ? searchParams.get('summaryNudge') !== 'false' : defaultSummaryNudge;
  // Express mode is locked to the payment step regardless of the URL ?step param.
  const canonicalStep = express ? 'payment' : validStep(searchParams.get('step'));

  const [currentStep, setCurrentStep] = useState<CheckoutStep>(canonicalStep);
  const [dealsData, setDealsData] = useState<Deal | null>(null);
  const [formData, setFormData] = useState<CheckoutFormData>(emptyFormData);
  const [loading, setLoading] = useState(true);
  const [savingAddress, setSavingAddress] = useState(false);
  const [showNotFound, setShowNotFound] = useState(false);
  const [payUpfront, setPayUpfront] = useState(false);
  const [stepStartTime, setStepStartTime] = useState<Date>(new Date());
  const hasLoadedData = useRef(false);
  const initialShipping = useRef<ShippingData | null>(null);
  const posthog = usePostHog();

  useEffect(() => {
    if (canonicalStep !== currentStep) {
      setCurrentStep(canonicalStep);
      setStepStartTime(new Date());
    }
  }, [canonicalStep, currentStep]);

  // ── Crash-reload detection ──────────────────────────────────────────────
  // Record this page load once, then report it if the tab looks like it is
  // reloading itself (see lib/crashReloadDetector.ts). Recording is split from
  // reporting because PostHog may not be ready at mount, and a crash landing in
  // between would otherwise lose the record entirely.
  const [crashSignal, setCrashSignal] = useState<CrashLoopSignal | null>(null);
  const mountRecorded = useRef(false);
  const crashReported = useRef(false);

  useEffect(() => {
    if (mountRecorded.current) return;
    mountRecorded.current = true;
    setCrashSignal(recordCheckoutMount({ step: canonicalStep }));
    // Mount-only: `canonicalStep` is read once, on purpose — we want the step
    // the browser landed on, not every step the customer walks through after.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!crashSignal || !posthog || crashReported.current) return;
    crashReported.current = true;
    posthog.capture(CheckoutEvents.CHECKOUT_CRASH_RELOAD_SUSPECTED, {
      [CheckoutEventProperties.DEAL_ID]: dealId,
      [CheckoutEventProperties.CURRENT_STEP]: crashSignal.step,
      [CheckoutEventProperties.MOUNT_COUNT]: crashSignal.mountCount,
      [CheckoutEventProperties.WINDOW_SECONDS]: crashSignal.windowSeconds,
      [CheckoutEventProperties.SECONDS_SINCE_PREVIOUS_MOUNT]: crashSignal.secondsSincePreviousMount,
      [CheckoutEventProperties.GAP_SECONDS]: crashSignal.gapSeconds,
      [CheckoutEventProperties.NAVIGATION_TYPE]: crashSignal.navigationType,
      ...crashSignal.environment,
      [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
    });
  }, [crashSignal, posthog, dealId]);

  useEffect(() => {
    if (hasLoadedData.current) return;

    const loadDealsData = async () => {
      try {
        setLoading(true);
        hasLoadedData.current = true;
        const response = await fetchDealsData(dealId);
        const deal = response.deal;
        setDealsData(deal);

        // Only add-ons this deal is actually offered are keyed here, so a
        // selection saved on an earlier visit can't revive one that is now
        // withheld (and get priced into the total / POSTed with the payment).
        const initialAddOns: Record<string, boolean> = {};
        deal.add_ons.forEach((addon) => {
          if (!isAddonOffered(deal, addon)) return;
          initialAddOns[addon.id.toString()] = false;
        });
        // Express checkout never carries add-ons — keep them all unselected.
        const savedAddOns = express ? null : safeGetItem(`checkout_addons_${dealId}`);
        if (savedAddOns) {
          try {
            const parsed = JSON.parse(savedAddOns) as Record<string, boolean>;
            Object.keys(parsed).forEach((addonId) => {
              if (addonId in initialAddOns) initialAddOns[addonId] = parsed[addonId];
            });
          } catch (error) {
            console.error('Failed to parse saved add-ons:', error);
          }
        }

        const initialInvoices: Record<string, boolean> = {};
        deal.invoices.forEach((invoice) => {
          initialInvoices[invoice.id.toString()] = invoice.status !== 'Paid';
        });

        const contactFullName = [deal.contact_first_name, deal.contact_last_name].filter(Boolean).join(' ');
        const shipping = {
          name: contactFullName || '',
          email: deal.contact_email || '',
          streetAddress: deal.mailing_address_street || '',
          city: deal.mailing_address_city || '',
          state: deal.mailing_address_state || '',
          country: normalizeCountry(deal.mailing_address_country || ''),
          zipCode: deal.mailing_address_zipcode || '',
        };
        initialShipping.current = shipping;

        setFormData({
          shipping,
          addOns: initialAddOns,
          invoices: initialInvoices,
          payment: {
            method: 'card',
            userEmail: shipping.email,
            cardholderName: shipping.name,
          },
        });

        if (posthog) {
          posthog.identify(deal.contact_email || `deal_${dealId}`, {
            [CheckoutEventProperties.DEAL_ID]: dealId,
            [CheckoutEventProperties.DEAL_TYPE]: deal.type,
            [CheckoutEventProperties.CURRENCY]: deal.currency,
            [CheckoutEventProperties.COUNTRY]: deal.mailing_address_country,
            name: deal.name,
            contact_email: deal.contact_email,
          });
          posthog.capture(CheckoutEvents.CHECKOUT_PAGE_VIEW, {
            [CheckoutEventProperties.DEAL_ID]: dealId,
            [CheckoutEventProperties.DEAL_TYPE]: deal.type,
            [CheckoutEventProperties.CURRENCY]: deal.currency,
            [CheckoutEventProperties.CURRENT_STEP]: canonicalStep,
            [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
          });
        }
      } catch (error) {
        console.error('API Error:', error);
        setShowNotFound(true);
        if (posthog) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          const networkError = isNetworkError(error);
          const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
          const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          const attempts = error instanceof NetworkError ? error.attempts : 1;
          // Offline, or a network reject while the tab is backgrounded, is a
          // client-side condition (Safari killed the request) — not a server
          // outage. Emit it as checkout_load_aborted so it stays in analytics
          // but doesn't page the team via the api_error → Slack alert.
          const isClientAbort = offline || (networkError && hidden);
          posthog.capture(isClientAbort ? CheckoutEvents.CHECKOUT_LOAD_ABORTED : CheckoutEvents.API_ERROR, {
            [CheckoutEventProperties.ERROR_TYPE]: 'deals_data_load_failed',
            [CheckoutEventProperties.ERROR_MESSAGE]: message,
            [CheckoutEventProperties.IS_NETWORK_ERROR]: networkError,
            [CheckoutEventProperties.WAS_OFFLINE]: offline,
            [CheckoutEventProperties.TAB_HIDDEN]: hidden,
            [CheckoutEventProperties.ATTEMPTS]: attempts,
            [CheckoutEventProperties.DEAL_ID]: dealId,
            [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
          });
        }
      } finally {
        setLoading(false);
      }
    };

    loadDealsData();
  }, [canonicalStep, dealId, posthog]);

  const handleStepChange = useCallback(
    (nextStep: CheckoutStep) => {
      const now = new Date();
      const timeSpent = now.getTime() - stepStartTime.getTime();

      if (posthog) {
        posthog.capture(CheckoutEvents.CHECKOUT_STEP_TRANSITION, {
          [CheckoutEventProperties.DEAL_ID]: dealId,
          [CheckoutEventProperties.FROM_STEP]: currentStep,
          [CheckoutEventProperties.TO_STEP]: nextStep,
          [CheckoutEventProperties.TIME_SPENT_MS]: timeSpent,
          [CheckoutEventProperties.TIME_SPENT_SECONDS]: Math.round(timeSpent / 1000),
          [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
        });
      }

      setCurrentStep(nextStep);
      setStepStartTime(now);
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('step', nextStep);
      nextParams.delete('flow');
      navigate({ search: nextParams.toString() });
    },
    [currentStep, dealId, navigate, posthog, searchParams, stepStartTime],
  );

  const updateFormData = useCallback(
    <K extends keyof CheckoutFormData>(section: K, data: Partial<CheckoutFormData[K]>) => {
      setFormData((prev) => {
        const currentSection = prev[section];
        const nextFormData = {
          ...prev,
          [section]: typeof currentSection === 'object' && currentSection !== null ? { ...currentSection, ...data } : data,
        } as CheckoutFormData;

        if (section === 'addOns' && dealId) {
          safeSetItem(`checkout_addons_${dealId}`, JSON.stringify(nextFormData.addOns));
        }

        if (posthog && dealsData) {
          if (section === 'addOns') {
            Object.keys(data as Record<string, boolean>).forEach((addonId) => {
              const addon = dealsData.add_ons.find((item) => item.id.toString() === addonId);
              if (!addon) return;
              const wasSelected = prev.addOns[addonId];
              const nowSelected = (data as Record<string, boolean>)[addonId];
              if (wasSelected !== nowSelected) {
                posthog.capture(nowSelected ? CheckoutEvents.ADDON_SELECTED : CheckoutEvents.ADDON_DESELECTED, {
                  [CheckoutEventProperties.ADDON_ID]: addonId,
                  [CheckoutEventProperties.ADDON_TITLE]: addon.title,
                  [CheckoutEventProperties.ADDON_AMOUNT]: addon.amount,
                  [CheckoutEventProperties.DEAL_ID]: dealId,
                  [CheckoutEventProperties.CURRENT_STEP]: currentStep,
                  [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
                });
              }
            });
          } else if (section === 'invoices') {
            Object.keys(data as Record<string, boolean>).forEach((invoiceId) => {
              const invoice = dealsData.invoices.find((item) => item.id.toString() === invoiceId);
              if (!invoice) return;
              const wasSelected = prev.invoices[invoiceId];
              const nowSelected = (data as Record<string, boolean>)[invoiceId];
              if (wasSelected !== nowSelected) {
                posthog.capture(nowSelected ? CheckoutEvents.INVOICE_SELECTED : CheckoutEvents.INVOICE_DESELECTED, {
                  [CheckoutEventProperties.INVOICE_ID]: invoiceId,
                  [CheckoutEventProperties.INVOICE_AMOUNT]: invoice.amount,
                  [CheckoutEventProperties.DEAL_ID]: dealId,
                  [CheckoutEventProperties.CURRENT_STEP]: currentStep,
                  [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
                });
              }
            });
          } else if (section === 'payment' && (data as Partial<PaymentFields>).method) {
            posthog.capture(CheckoutEvents.PAYMENT_METHOD_CHANGED, {
              [CheckoutEventProperties.PAYMENT_METHOD]: (data as Partial<PaymentFields>).method,
              [CheckoutEventProperties.DEAL_ID]: dealId,
              [CheckoutEventProperties.CURRENT_STEP]: currentStep,
              [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
            });
          }
        }

        return nextFormData;
      });
    },
    [currentStep, dealId, dealsData, posthog],
  );

  const availableAddOns = useMemo(() => {
    if (!dealsData?.add_ons) return [];
    const enriched = dealsData.add_ons
      .filter((addon) => isAddonOffered(dealsData, addon))
      .map(enrichAddon);

    // Surface the monthly/annual plan first — it becomes the hero in the
    // bundle layout and the opening slide in the carousel layout. We do a
    // stable partition rather than a full sort so the relative order of all
    // the other add-ons is preserved.
    const subscriptions = enriched.filter((addon) => addon.subscription);
    const others = enriched.filter((addon) => !addon.subscription);
    return [...subscriptions, ...others];
  }, [dealsData]);

  // The "Year-Round" annual upsell interstitial. Shows for every one-time deal
  // that carries an Annual Partnership (Subscription) add-on, whatever the size:
  // full page, two-page spread, half page, 1/6 page, cover wrap, … The pay
  // backend decides which plan a deal is offered and what it costs; pricing is
  // read straight off the deal: `fromPrice` is the invoice amount, `toPrice` is
  // the add-on's monthly amount (the amount the backend charges). Only shown when
  // the monthly amount really is lower than today's invoice.
  const annualUpsell = useMemo(() => {
    if (!dealsData || dealsData.type !== 'One Time') return null;
    const addon = availableAddOns.find((a) => a.subscription && a.kind === 'annual');
    if (!addon) return null;
    const fromPrice = parseNumber(dealsData.amount);
    const toPrice = addon.price;
    if (!(toPrice > 0) || !(fromPrice > toPrice)) return null;
    const placement = annualPlacementOf(`${addon.title || ''} ${addon.source?.product_name || ''}`);
    return {
      addon,
      placement,
      placementPhrase: ANNUAL_PLACEMENT_COPY[placement].phrase,
      fromPrice,
      toPrice,
    };
  }, [dealsData, availableAddOns]);

  // A/B test: comparison open vs collapsed on the annual screen. The arm is
  // registered as a PostHog super property so every later event this session
  // (payment_succeeded included) carries it, plus one exposure event per visit
  // to the screen.
  const compareArm = useMemo(
    () => annualCompareArm(dealId, searchParams.get('compare')),
    [dealId, searchParams],
  );
  const compareExposed = useRef(false);
  useEffect(() => {
    if (!posthog || !annualUpsell) return;
    posthog.register({ [ANNUAL_COMPARE_TEST]: compareArm });
    if (!express && currentStep === 'annual' && !compareExposed.current) {
      compareExposed.current = true;
      posthog.capture(CheckoutEvents.ANNUAL_COMPARE_EXPOSED, {
        [CheckoutEventProperties.DEAL_ID]: dealId,
        test: ANNUAL_COMPARE_TEST,
        arm: compareArm,
        from_price: annualUpsell.fromPrice,
        to_price: annualUpsell.toPrice,
        placement: annualUpsell.placementPhrase,
        viewport_width: typeof window !== 'undefined' ? window.innerWidth : null,
        viewport_height: typeof window !== 'undefined' ? window.innerHeight : null,
        [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
      });
    }
  }, [posthog, annualUpsell, compareArm, express, currentStep, dealId]);

  // If we land on the annual step but the deal isn't eligible (e.g. a shared
  // ?step=annual link on a non-eligible deal), fall through to the add-ons step.
  useEffect(() => {
    if (!express && currentStep === 'annual' && dealsData && !annualUpsell) {
      handleStepChange('addons');
    }
  }, [express, currentStep, dealsData, annualUpsell, handleStepChange]);

  const getProcessingFeeRate = useCallback(
    (country: string) => {
      if (dealsData?.processing_fee_exempt) return 0;
      const normalizedCountry = country.toLowerCase().trim();
      return ['usa', 'us', 'united states', 'united states of america'].includes(normalizedCountry) ? 0.029 : 0.024;
    },
    [dealsData?.processing_fee_exempt],
  );

  const subtotal = useMemo(() => {
    if (!dealsData) return 0;
    let transactionAmount = 0;

    // Invoice total with the line the subscription pays for removed
    // (single-product invoice → 0, multi-product → that one line subtracted).
    const adjustedInvoiceTotal = getSelectedInvoiceTotal(dealsData, formData.invoices, getInvoiceSwap(dealsData, formData.addOns));

    if (paysByInvoice(dealsData.type)) {
      // One Time, BOGO and Contract deals are paid via invoices only. When there
      // are no (unpaid) invoices the customer owes nothing up front — do NOT fall
      // back to the raw deal amount (the old PaymentForm never did, which is why a
      // no-invoice deal must read $0, not the placement price). Add-ons add below.
      transactionAmount = adjustedInvoiceTotal;
    } else if (dealsData.type === 'Subscription') {
      if (dealsData.has_active_subscription) {
        transactionAmount = adjustedInvoiceTotal;
      } else {
        // Starting the subscription charges its first month plus whatever is
        // left on the selected invoices — both go on the card today.
        transactionAmount = parseNumber(dealsData.monthly_subscription_price) + adjustedInvoiceTotal;
      }
    } else {
      transactionAmount = dealsData.amount || 0;
    }

    if (dealsData.add_ons) {
      const selectedAddOns = dealsData.add_ons.filter((addon) => formData.addOns[addon.id.toString()]);
      // A subscription add-on paid upfront contributes its full term
      // (monthly × months − discount) instead of a single month's price.
      const addonAmount = (addon: (typeof selectedAddOns)[number]) =>
        payUpfront && addon.type === 'Subscription'
          ? annualUpfrontTotal(parseNumber(addon.amount), addon.total_months ?? 12)
          : parseNumber(addon.amount);
      if (selectedAddOns.length > 0) {
        if (dealsData.has_active_subscription) {
          transactionAmount += selectedAddOns.reduce((sum, addon) => {
            if (addon.type === 'Subscription') return sum;
            return sum + parseNumber(addon.amount);
          }, 0);
        } else if (dealsData.type === 'Subscription') {
          // New subscription: the monthly_subscription_price is the recurring
          // base, so add-ons always stack on top of it (never replace it).
          // The invoice-replace logic below only applies to deal types whose
          // base IS an invoice/deal amount that an add-on can stand in for.
          transactionAmount += selectedAddOns.reduce((sum, addon) => sum + addonAmount(addon), 0);
        } else if (selectedAddOns.length > 1) {
          // Add-ons + whatever invoice products remain after removing the subscribed one.
          transactionAmount = adjustedInvoiceTotal + selectedAddOns.reduce((sum, addon) => sum + addonAmount(addon), 0);
        } else {
          const addon = selectedAddOns[0];
          if (addon.pricing_behavior?.toLowerCase() === 'add') {
            transactionAmount += addonAmount(addon);
          } else {
            // Replace: the subscribed product is already excluded from the invoice
            // total above, so the add-on amount is added to the remaining products.
            transactionAmount = adjustedInvoiceTotal + addonAmount(addon);
          }
        }
      }
    }

    return transactionAmount;
  }, [dealsData, formData.addOns, formData.invoices, payUpfront]);

  const total = useMemo(() => {
    if (!dealsData || subtotal <= 0) return 0;
    if (dealsData.type === 'Subscription' && !dealsData.has_active_subscription) {
      // The processing fee covers only the invoice part — never the subscription
      // month — and is waived when an add-on is selected, as on the backend.
      const invoicePart = getSelectedInvoiceTotal(dealsData, formData.invoices, getInvoiceSwap(dealsData, formData.addOns));
      if (formData.payment.method === 'check' || invoicePart <= 0 || Object.values(formData.addOns).some(Boolean)) {
        return parseFloat(subtotal.toFixed(2));
      }
      const fee = backendProcessingFee(invoicePart, getProcessingFeeRate(formData.shipping.country || ''));
      return parseFloat((subtotal + fee).toFixed(2));
    }
    if (dealsData.type === 'Subscription' && dealsData.has_active_subscription) {
      // Already subscribed: the invoices are charged on their own. Like the
      // backend, no fee when an add-on is selected.
      if (formData.payment.method === 'check' || Object.values(formData.addOns).some(Boolean)) return parseFloat(subtotal.toFixed(2));
      const fee = backendProcessingFee(subtotal, getProcessingFeeRate(formData.shipping.country || ''));
      return parseFloat((subtotal + fee).toFixed(2));
    }
    if (paysByInvoice(dealsData.type)) {
      if (formData.payment.method === 'check' || Object.values(formData.addOns).some(Boolean)) return parseFloat(subtotal.toFixed(2));
      const fee = backendProcessingFee(subtotal, getProcessingFeeRate(formData.shipping.country || ''));
      return parseFloat((subtotal + fee).toFixed(2));
    }
    return parseFloat(subtotal.toFixed(2));
  }, [dealsData, formData.addOns, formData.invoices, formData.payment.method, formData.shipping.country, getProcessingFeeRate, subtotal]);

  const handleShippingNext = async () => {
    if (!dealId) return;
    const changed = JSON.stringify(initialShipping.current) !== JSON.stringify(formData.shipping);
    if (changed) {
      try {
        setSavingAddress(true);
        await saveAddress({
          uuid: dealId,
          shipping_street_address: formData.shipping.streetAddress,
          shipping_city: formData.shipping.city,
          shipping_state: formData.shipping.state,
          shipping_zipcode: formData.shipping.zipCode,
          shipping_country: formData.shipping.country,
        });
        initialShipping.current = formData.shipping;
      } catch (error) {
        console.error('Failed to save address:', error);
      } finally {
        setSavingAddress(false);
      }
    }
    // Eligible one-time deals (any size with an annual plan) get the annual upsell interstitial
    // in the middle of the flow; everyone else goes straight to Customize.
    handleStepChange(annualUpsell ? 'annual' : 'addons');
  };

  const toggleAddon = (id: string) => updateFormData('addOns', { [id]: !formData.addOns[id] });
  const hasSubscriptionUpgrade = !!(
    dealsData?.has_active_subscription &&
    dealsData.add_ons?.some((addon) => addon.type === 'Subscription' && formData.addOns[addon.id.toString()])
  );

  if (loading) {
    return (
      <div className="hc-redesign hc-loading" data-theme={theme}>
        <img className="hc-loading-logo" src="/logo-final.png" alt="HAVEN" />
        <div className="hc-spinner" />
        <p>Loading your checkout...</p>
      </div>
    );
  }

  if (showNotFound || !dealsData) return <NotFound />;

  const isPaymentStep = currentStep === 'payment';
  const showSummary = currentStep !== 'shipping';
  const currency = (dealsData.currency as 'USD' | 'CAD') || 'USD';

  // "Pay upfront" only applies when a subscription add-on is actually selected.
  const annualAddon = availableAddOns.find((addon) => addon.subscription);
  const annualSelected = !!annualAddon && !!formData.addOns[annualAddon.id];
  const effectiveUpfront = payUpfront && annualSelected;
  const billingOption: 'monthly' | 'annual_upfront' = effectiveUpfront ? 'annual_upfront' : 'monthly';

  // Express checkout pays outstanding one-time invoices only. If there are none,
  // there's nothing to charge — show a clear message instead of a $0 form.
  const hasUnpaidInvoices = (dealsData.invoices || []).some((invoice) => invoice.status !== 'Paid');
  if (express && !hasUnpaidInvoices) {
    return (
      <div className="hc-redesign" data-theme={theme}>
        <Topbar />
        <div className="hc-express-empty">
          <h2>You're all set</h2>
          <p>There are no outstanding invoices to pay on this account right now.</p>
        </div>
      </div>
    );
  }

  // Full-screen annual upsell interstitial — takes over the whole screen (its own
  // header/footer), then both CTAs continue to Pay.
  if (!express && currentStep === 'annual' && annualUpsell) {
    return (
      <AnnualUpsell
        firstName={dealsData.contact_first_name?.trim() || dealsData.name?.trim().split(/\s+/)[0] || ''}
        invoiceNum={dealsData.invoices?.[0]?.invoice_num || ''}
        fromPrice={annualUpsell.fromPrice}
        toPrice={annualUpsell.toPrice}
        placement={annualUpsell.placement}
        compareOpen={compareArm === 'open'}
        onCompareToggle={(open) => {
          posthog?.capture(CheckoutEvents.ANNUAL_COMPARE_TOGGLED, {
            [CheckoutEventProperties.DEAL_ID]: dealId,
            test: ANNUAL_COMPARE_TEST,
            arm: compareArm,
            open,
            [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
          });
        }}
        onUpgrade={() => {
          posthog?.capture(CheckoutEvents.ANNUAL_UPSELL_CHOICE, {
            [CheckoutEventProperties.DEAL_ID]: dealId,
            choice: 'upgrade',
            test: ANNUAL_COMPARE_TEST,
            arm: compareArm,
            from_price: annualUpsell.fromPrice,
            to_price: annualUpsell.toPrice,
            placement: annualUpsell.placementPhrase,
            [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
          });
          updateFormData('addOns', { [annualUpsell.addon.id]: true });
          handleStepChange('payment');
        }}
        onDecline={() => {
          posthog?.capture(CheckoutEvents.ANNUAL_UPSELL_CHOICE, {
            [CheckoutEventProperties.DEAL_ID]: dealId,
            choice: 'decline',
            test: ANNUAL_COMPARE_TEST,
            arm: compareArm,
            from_price: annualUpsell.fromPrice,
            to_price: annualUpsell.toPrice,
            placement: annualUpsell.placementPhrase,
            [CheckoutEventProperties.TIMESTAMP]: getTimestamp(),
          });
          updateFormData('addOns', { [annualUpsell.addon.id]: false });
          handleStepChange('payment');
        }}
      />
    );
  }

  return (
    <div className="hc-redesign" data-theme={theme}>
      <Topbar />
      {!express && <Stepper currentStep={currentStep} onJump={handleStepChange} />}

      <div className={`hc-layout ${currentStep === 'shipping' ? 'solo' : ''}`}>
        <main className="hc-main-pane">
          {currentStep === 'shipping' && (
            <DetailsStep
              data={formData.shipping}
              onUpdate={(data) => updateFormData('shipping', data)}
              onNext={handleShippingNext}
              loading={savingAddress}
            />
          )}

          {currentStep === 'addons' && (
            <AddonsStep
              addons={availableAddOns}
              selected={formData.addOns}
              onToggle={toggleAddon}
              onBack={() => handleStepChange('shipping')}
              onNext={() => handleStepChange('payment')}
              layout={layout}
              anchorPricing={anchorPricing}
              socialProof={socialProof}
              customerName={formData.shipping.name}
            />
          )}

          {isPaymentStep && (
            <PaymentStep
              data={formData.payment}
              onUpdate={(data) => updateFormData('payment', data)}
              onBack={() => handleStepChange('addons')}
              total={total}
              currency={currency}
              shippingData={formData.shipping}
              addOns={formData.addOns}
              invoices={formData.invoices}
              deal={dealsData}
              dealId={dealId || ''}
              hasSubscriptionUpgrade={hasSubscriptionUpgrade}
              billingOption={billingOption}
              addonLayout={layout}
              hideBack={express}
            />
          )}
        </main>

        {showSummary && (
          <OrderSummary
            deal={dealsData}
            addons={express ? [] : availableAddOns}
            selected={formData.addOns}
            invoices={dealsData.invoices}
            invoiceSelection={formData.invoices}
            onInvoiceToggle={(id, selectedInvoice) => updateFormData('invoices', { [id]: selectedInvoice })}
            subtotal={subtotal}
            total={total}
            currency={currency}
            summaryNudge={express ? false : summaryNudge}
            isPayStep={isPaymentStep}
            payUpfront={effectiveUpfront}
            onAddNudge={toggleAddon}
            onToggleAnnual={() => {
              const annual = availableAddOns.find((addon) => addon.subscription);
              if (annual) toggleAddon(annual.id);
            }}
            onToggleUpfront={() => setPayUpfront((value) => !value)}
            onRemove={toggleAddon}
          />
        )}
      </div>
    </div>
  );
}
