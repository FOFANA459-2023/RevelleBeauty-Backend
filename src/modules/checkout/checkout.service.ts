import type { Pool, PoolClient } from 'pg';
import Stripe from 'stripe';
import type {
  CartItemInput,
  CreateCheckoutSessionResponse,
  OrderConfirmation,
  OrderConfirmationResponse,
} from '@contracts/index';
import { env, isProd, stripeEnabled } from '../../config/env.js';
import { badRequest, conflict, notFound, unavailable } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { storage } from '../../lib/storage.js';
import { invalidateCatalog } from '../../lib/cache.js';
import { priceCart } from './pricing.service.js';
import { getSettings } from '../catalog/catalog.service.js';
import { queueEmail } from '../../lib/emailOutbox.js';
import { sendStoreWhatsApp } from '../../lib/whatsapp.js';
import {
  customerOrderEmail,
  customerStatusEmail,
  storeOrderEmail,
  storeOrderWhatsApp,
  type Links,
  type OrderForMessage,
  type StatusStage,
} from '../../lib/emails/orderMessages.js';

export const stripe = stripeEnabled
  ? new Stripe(env.STRIPE_SECRET_KEY!, { apiVersion: '2025-08-27.basil' })
  : null;

/* ---------- create session ---------- */

export interface CheckoutShipping {
  name: string;
  phone: string | null;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface CheckoutCustomer {
  id: string;
  email: string;
}

interface CreatedOrder {
  orderId: string;
  orderNumber: string;
  lines: Awaited<ReturnType<typeof priceCart>>['lines'];
  totals: { subtotalCents: number; shippingCents: number; totalCents: number; currency: string };
}

/**
 * Prices the cart server-side and writes the order + item snapshots in one
 * transaction. The order waits 30 minutes for its payment.
 */
async function createOrder(
  pool: Pool,
  items: CartItemInput[],
  customer: CheckoutCustomer,
  shipping: CheckoutShipping,
): Promise<CreatedOrder> {
  const settings = await getSettings(pool);
  if (!settings.checkoutEnabled) throw unavailable('Checkout is temporarily disabled');

  if (items.length === 0 || items.length > env.MAX_CART_LINES) {
    throw badRequest(`Cart must have 1-${env.MAX_CART_LINES} lines`);
  }

  const { lines, issues } = await priceCart(pool, items);

  // Any issue is a 409 the UI can reconcile from.
  if (issues.length > 0) {
    throw conflict('Your bag has changed — please review it', { issues });
  }

  const subtotalCents = lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0);
  const freeShipping =
    settings.freeShippingThresholdCents != null &&
    subtotalCents >= settings.freeShippingThresholdCents;
  const shippingCents = freeShipping ? 0 : settings.flatShippingCents;
  const totalCents = subtotalCents + shippingCents;

  // Order + snapshot items BEFORE any payment session exists.
  const client = await pool.connect();
  let orderId: string;
  let orderNumber: string;
  try {
    await client.query('begin');
    const { rows } = await client.query<{ id: string; order_number: string }>(
      `insert into orders
         (status, customer_id, email, customer_name, phone,
          shipping_name, shipping_line1, shipping_line2, shipping_city,
          shipping_state, shipping_postal_code, shipping_country,
          currency, subtotal_cents, shipping_cents, total_cents, expires_at)
       values ('pending', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               $12, $13, $14, $15, now() + interval '30 minutes')
       returning id, order_number`,
      [
        customer.id, customer.email, shipping.name, shipping.phone,
        shipping.name, shipping.line1, shipping.line2, shipping.city,
        shipping.state, shipping.postalCode, shipping.country,
        settings.currency, subtotalCents, shippingCents, totalCents,
      ],
    );
    orderId = rows[0]!.id;
    orderNumber = rows[0]!.order_number;

    for (const l of lines) {
      await client.query(
        `insert into order_items
           (order_id, product_id, variant_id, product_name, product_slug,
            variant_name, variant_hex, sku, image_path, unit_price_cents, quantity)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          orderId, l.productId, l.variantId, l.productName, l.productSlug,
          l.variantName, l.hexColor, l.shadeCode ?? null,
          l.imageUrl ? stripPublicUrl(l.imageUrl) : null,
          l.unitPriceCents, l.quantity,
        ],
      );
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }

  return {
    orderId,
    orderNumber,
    lines,
    totals: { subtotalCents, shippingCents, totalCents, currency: settings.currency },
  };
}

export async function createCheckoutSession(
  pool: Pool,
  items: CartItemInput[],
  customer: CheckoutCustomer,
  shipping: CheckoutShipping,
): Promise<CreateCheckoutSessionResponse> {
  const { orderId, orderNumber, lines, totals } = await createOrder(
    pool, items, customer, shipping,
  );
  const { shippingCents } = totals;
  const settings = await getSettings(pool);

  if (!stripe) {
    // Dev mock mode: no Stripe keys yet. The frontend redirects to a local
    // mock-payment page which then calls POST /api/checkout/mock-pay.
    if (isProd) throw unavailable('Payments are not configured');
    const sessionId = `mock_${orderId}`;
    await pool.query(`update orders set stripe_checkout_session_id = $1 where id = $2`, [
      sessionId, orderId,
    ]);
    return {
      checkoutUrl: `${env.FRONTEND_URL}/checkout/mock?session_id=${sessionId}`,
      sessionId,
      orderId,
      orderNumber,
      totals,
    };
  }

  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      // Charge in the store's currency only. With Adaptive Pricing on, Stripe
      // lets the shopper pay in their local currency (yen, CAD…), the paid
      // currency then differs from the order's, and the order is held for
      // review with no confirmation email. Their bank converts instead.
      adaptive_pricing: { enabled: false },
      line_items: lines.map((l) => ({
        quantity: l.quantity,
        price_data: {
          currency: settings.currency.toLowerCase(),
          unit_amount: l.unitPriceCents,
          product_data: {
            name: l.variantName !== 'Default'
              ? `${l.productName} — ${l.shadeCode ? `${l.shadeCode} ` : ''}${l.variantName}`
              : l.productName,
            metadata: { variant_id: l.variantId, product_id: l.productId },
          },
        },
      })),
      client_reference_id: orderId,
      metadata: { order_id: orderId, order_number: orderNumber },
      payment_intent_data: { metadata: { order_id: orderId, order_number: orderNumber } },
      // Address and phone were collected on our own checkout page (logged-in
      // customers), so Stripe doesn't ask again.
      customer_email: customer.email,
      shipping_options: [
        {
          shipping_rate_data: {
            type: 'fixed_amount',
            display_name: shippingCents === 0 ? 'Free shipping' : 'Standard shipping',
            fixed_amount: { amount: shippingCents, currency: settings.currency.toLowerCase() },
            delivery_estimate: {
              minimum: { unit: 'business_day', value: 3 },
              maximum: { unit: 'business_day', value: 7 },
            },
          },
        },
      ],
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      // {CHECKOUT_SESSION_ID} is a literal Stripe template — never encode it.
      success_url: `${env.FRONTEND_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.FRONTEND_URL}/cart?canceled=1`,
    },
    { idempotencyKey: `checkout:${orderId}` },
  );

  await pool.query(`update orders set stripe_checkout_session_id = $1 where id = $2`, [
    session.id, orderId,
  ]);

  return { checkoutUrl: session.url!, sessionId: session.id, orderId, orderNumber, totals };
}

export async function loadOrderForMessage(pool: Pool | PoolClient, orderId: string): Promise<OrderForMessage> {
  const { rows } = await pool.query(`select * from orders where id = $1`, [orderId]);
  const o = rows[0];
  if (!o) throw notFound('Order not found');
  const { rows: items } = await pool.query(
    `select * from order_items where order_id = $1 order by created_at`,
    [orderId],
  );
  return {
    id: o.id,
    orderNumber: o.order_number,
    placedAt: new Date(o.created_at),
    customerName: o.customer_name ?? o.shipping_name ?? 'Customer',
    email: o.email,
    phone: o.phone,
    currency: o.currency.trim(),
    subtotalCents: o.subtotal_cents,
    shippingCents: o.shipping_cents,
    totalCents: o.total_cents,
    trackingNumber: o.tracking_number ?? null,
    trackingUrl: o.tracking_url ?? null,
    shipping: {
      name: o.shipping_name,
      line1: o.shipping_line1,
      line2: o.shipping_line2,
      city: o.shipping_city,
      state: o.shipping_state,
      postalCode: o.shipping_postal_code,
      country: (o.shipping_country ?? '').trim(),
    },
    items: items.map((i) => ({
      productName: i.product_name,
      // "HS02 Rosy Kiss": the code is what is printed on the stock.
      variantName: i.sku && i.variant_name !== 'Default' ? `${i.sku} ${i.variant_name}` : i.variant_name,
      quantity: i.quantity,
      unitPriceCents: i.unit_price_cents,
      lineTotalCents: i.line_total_cents,
      imageUrl: i.image_path ? absoluteUrl(storage.publicUrl(i.image_path)) : null,
    })),
  };
}

/** Emails are read far from the site: a relative /uploads/... link would not load. */
function absoluteUrl(url: string): string {
  return url.startsWith('/') ? `${env.FRONTEND_URL}${url}` : url;
}

const mailLinks = (): Links => ({
  site: env.FRONTEND_URL.replace(/\/+$/, ''),
  storeWhatsapp: env.STORE_WHATSAPP ?? null,
});

/**
 * The paid-order emails (customer receipt + store copy) and the store
 * WhatsApp. Emails go through the outbox: a failed send is retried until it
 * is delivered, not lost. Exported so a missed order can be re-sent.
 */
export async function notifyNewOrder(pool: Pool, orderId: string): Promise<void> {
  const order = await loadOrderForMessage(pool, orderId);
  const links = mailLinks();
  const adminUrl = `${links.site}/admin/orders/${order.id}`;
  const jobs: [string, Promise<void>][] = [
    ['customer email', queueEmail(pool, customerOrderEmail(order, links), { kind: 'order_paid_customer', orderId })],
    ['store whatsapp', sendStoreWhatsApp(storeOrderWhatsApp(order, { adminUrl }))],
  ];
  if (env.STORE_ORDER_EMAIL) {
    jobs.push([
      'store email',
      queueEmail(pool, storeOrderEmail(order, { to: env.STORE_ORDER_EMAIL, adminUrl, links }), {
        kind: 'order_paid_store',
        orderId,
      }),
    ]);
  }
  const results = await Promise.allSettled(jobs.map(([, p]) => p));
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      logger.error({ err: r.reason, orderNumber: order.orderNumber }, `new-order ${jobs[i]![0]} failed`);
    }
  });
}

/**
 * Emails the customer that their order moved on (packaged, shipped with its
 * tracking details, delivered). A failure is logged; the stage change stands.
 */
export async function notifyStatusChange(
  pool: Pool,
  orderId: string,
  stage: StatusStage,
  storeNote: string | null,
): Promise<void> {
  try {
    const order = await loadOrderForMessage(pool, orderId);
    if (!order.email) return;
    await queueEmail(pool, customerStatusEmail(order, stage, mailLinks(), storeNote), {
      kind: `order_${stage}`,
      orderId,
    });
  } catch (err) {
    logger.error({ err, orderId, stage }, 'status email failed');
  }
}

function stripPublicUrl(url: string): string {
  // Reverse of storage.publicUrl for snapshotting the raw path.
  const idx = url.indexOf('/uploads/');
  if (idx >= 0) return url.slice(idx + '/uploads/'.length);
  const pub = url.indexOf('/object/public/');
  if (pub >= 0) {
    const rest = url.slice(pub + '/object/public/'.length);
    return rest.slice(rest.indexOf('/') + 1);
  }
  return url;
}

/* ---------- mark paid (shared by webhook, success fallback, and mock) ---------- */

export interface PaidDetails {
  paymentIntentId: string | null;
  email: string | null;
  customerName: string | null;
  phone: string | null;
  shipping: Record<string, string | null> | null;
  amountTotalCents: number | null;
  /** ISO currency Stripe charged in ("usd"); null when not from Stripe. */
  currency: string | null;
  raw: unknown;
}

export async function markOrderPaid(
  db: Pool,
  orderId: string,
  d: PaidDetails,
): Promise<void> {
  // The amount is checked inside mark_order_paid; the currency is checked
  // here. A payment in a different currency than the order is never trusted
  // as "paid in full": a mismatched amount routes the order to needs_review,
  // where a person looks at it before anything ships.
  let amount = d.amountTotalCents;
  if (d.currency) {
    const { rows } = await db.query<{ currency: string }>(`select currency from orders where id = $1`, [orderId]);
    const expected = rows[0]?.currency.trim().toLowerCase();
    if (expected && d.currency.toLowerCase() !== expected) {
      logger.error({ orderId, charged: d.currency, expected }, 'payment currency does not match the order');
      amount = -1;
    }
  }
  await db.query(`select mark_order_paid($1,$2,$3,$4,$5,$6,$7,$8)`, [
    orderId,
    d.paymentIntentId,
    d.email,
    d.customerName,
    d.phone,
    d.shipping ? JSON.stringify(d.shipping) : null,
    amount,
    d.raw ? JSON.stringify(d.raw) : null,
  ]);
  // Stock just changed — refresh the public catalog (inStock flags).
  invalidateCatalog();

  // Tell the store and the customer — once. The webhook and the success-page
  // fallback can both confirm the same payment; whichever claims the order
  // first sends the messages. A failed message never fails the payment.
  const { rowCount } = await db.query(
    `update orders set notified_at = now()
      where id = $1 and payment_status = 'paid' and notified_at is null`,
    [orderId],
  );
  if (rowCount) await notifyNewOrder(db, orderId);
}

/* ---------- confirmation (success page) ---------- */

/** Who is asking: only the customer who placed an order (or an admin) may see it. */
export interface Viewer {
  id: string;
  role: 'customer' | 'admin';
}

export async function getOrderConfirmation(
  pool: Pool,
  sessionId: string,
  viewer: Viewer,
): Promise<OrderConfirmationResponse> {
  const order = await loadOrderBySession(pool, sessionId);
  // Someone else's order answers exactly like a missing one: the session id
  // in a shared or leaked URL reveals nothing about the order behind it.
  if (!order || (viewer.role !== 'admin' && order.customer_id !== viewer.id)) {
    throw notFound('Order not found');
  }

  if (order.status === 'pending' && stripe && !sessionId.startsWith('mock_')) {
    // The redirect can beat the webhook. Ask Stripe directly (server-side —
    // never a client claim) and finalize with the same idempotent function.
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.payment_status === 'paid') {
        await markOrderPaid(pool, order.id, {
          paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
          email: session.customer_details?.email ?? null,
          customerName: session.customer_details?.name ?? null,
          phone: session.customer_details?.phone ?? null,
          shipping: extractShipping(session),
          amountTotalCents: session.amount_total,
          currency: session.currency,
          raw: session,
        });
        return getOrderConfirmation(pool, sessionId, viewer);
      }
      if (session.status === 'expired') return { status: 'expired', order: null };
    } catch (err) {
      logger.warn({ err, sessionId }, 'stripe session retrieve failed');
    }
    return { status: 'processing', order: null };
  }

  if (order.status === 'pending') return { status: 'processing', order: null };
  if (order.status === 'expired' || order.status === 'cancelled') {
    return { status: 'expired', order: null };
  }

  return { status: 'paid', order: await buildConfirmation(pool, order) };
}

interface OrderRow {
  id: string;
  customer_id: string | null;
  order_number: string;
  status: string;
  email: string | null;
  currency: string;
  subtotal_cents: number;
  shipping_cents: number;
  tax_cents: number;
  total_cents: number;
  shipping_name: string | null;
  shipping_line1: string | null;
  shipping_line2: string | null;
  shipping_city: string | null;
  shipping_state: string | null;
  shipping_postal_code: string | null;
  shipping_country: string | null;
  paid_at: string | null;
  created_at: string;
}

async function loadOrderBySession(pool: Pool, sessionId: string): Promise<OrderRow | null> {
  const { rows } = await pool.query<OrderRow>(
    `select * from orders where stripe_checkout_session_id = $1`,
    [sessionId],
  );
  return rows[0] ?? null;
}

async function buildConfirmation(pool: Pool, o: OrderRow): Promise<OrderConfirmation> {
  const { rows: items } = await pool.query<{
    product_name: string;
    product_slug: string;
    variant_name: string;
    variant_hex: string | null;
    quantity: number;
    unit_price_cents: number;
    line_total_cents: number;
    image_path: string | null;
  }>(`select * from order_items where order_id = $1 order by created_at`, [o.id]);

  return {
    orderNumber: o.order_number,
    email: o.email,
    placedAt: o.paid_at ?? o.created_at,
    currency: o.currency.trim(),
    subtotalCents: o.subtotal_cents,
    shippingCents: o.shipping_cents,
    taxCents: o.tax_cents,
    totalCents: o.total_cents,
    shipping: o.shipping_line1
      ? {
          name: o.shipping_name,
          line1: o.shipping_line1,
          line2: o.shipping_line2,
          city: o.shipping_city,
          state: o.shipping_state,
          postalCode: o.shipping_postal_code,
          country: o.shipping_country,
        }
      : null,
    items: items.map((i) => ({
      productName: i.product_name,
      productSlug: i.product_slug,
      variantName: i.variant_name,
      variantHex: i.variant_hex,
      quantity: i.quantity,
      unitPriceCents: i.unit_price_cents,
      lineTotalCents: i.line_total_cents,
      imageUrl: i.image_path ? storage.publicUrl(i.image_path) : null,
    })),
  };
}

export function extractShipping(session: Stripe.Checkout.Session): Record<string, string | null> | null {
  // Basil API: shipping details live in collected_information.
  const collected = (session as unknown as {
    collected_information?: {
      shipping_details?: { name?: string | null; address?: Stripe.Address | null };
    };
  }).collected_information;
  const details = collected?.shipping_details;
  const addr = details?.address;
  if (!addr) return null;
  return {
    name: details?.name ?? null,
    line1: addr.line1 ?? null,
    line2: addr.line2 ?? null,
    city: addr.city ?? null,
    state: addr.state ?? null,
    postal_code: addr.postal_code ?? null,
    country: addr.country ?? null,
  };
}
