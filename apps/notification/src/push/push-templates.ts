import type { Locale } from '../mail/templates.js';

/**
 * The push templates of P0.7. Push payloads stay deliberately small and
 * PII-free: an order number is safe to show on a lock screen, a customer's
 * name, phone, address or e-mail is not. Deep-link ids travel in `data`, not
 * in the visible text.
 */
export const PUSH_TEMPLATE_NAMES = [
  'CUSTOMER_APPROVED',
  'ORDER_REQUESTED',
  'ORDER_STATUS_CHANGED',
  'INVOICE_REJECTED',
] as const;

export type PushTemplateName = (typeof PUSH_TEMPLATE_NAMES)[number];

export interface RenderedPush {
  title: string;
  body: string;
}

interface PushTemplate {
  title: Record<Locale, string>;
  body: Record<Locale, (params: Record<string, unknown>) => string>;
}

const TEMPLATES: Record<PushTemplateName, PushTemplate> = {
  CUSTOMER_APPROVED: {
    title: { ar: 'تم اعتماد حسابك', en: 'Your account is approved' },
    body: {
      ar: () => 'يمكنك الآن تسجيل الدخول إلى تطبيق بكداش.',
      en: () => 'You can now sign in to the bkdash app.',
    },
  },
  ORDER_REQUESTED: {
    title: { ar: 'طلب جديد', en: 'New order' },
    body: {
      ar: (params) => `وصل طلب جديد رقم ${String(params['orderNo'])}.`,
      en: (params) => `New order ${String(params['orderNo'])} needs review.`,
    },
  },
  ORDER_STATUS_CHANGED: {
    title: { ar: 'تحديث حالة الطلب', en: 'Order status updated' },
    body: {
      ar: (params) =>
        `طلبك ${String(params['orderNo'])} أصبح الآن ${String(params['status'])}.`,
      en: (params) =>
        `Your order ${String(params['orderNo'])} is now ${String(params['status'])}.`,
    },
  },
  INVOICE_REJECTED: {
    title: { ar: 'رفض فاتورة', en: 'Invoice rejected' },
    body: {
      ar: () => 'تعذر ترحيل فاتورة مبيعات؛ راجع الفواتير في لوحة التحكم.',
      en: () => 'A sales invoice could not be posted; review invoices in the dashboard.',
    },
  },
};

function requireString(
  template: PushTemplateName,
  params: Record<string, unknown>,
  field: string,
): string {
  const value = params[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${template} push requires { ${field}: string }`);
  }
  return value;
}

function validatedParams(
  template: PushTemplateName,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (template === 'ORDER_REQUESTED') {
    return { orderNo: requireString(template, params, 'orderNo') };
  }
  if (template === 'ORDER_STATUS_CHANGED') {
    return {
      orderNo: requireString(template, params, 'orderNo'),
      status: requireString(template, params, 'status'),
    };
  }
  return {};
}

/** Renders one push notification for the device's locale. */
export function renderPush(
  template: PushTemplateName,
  locale: Locale,
  params: Record<string, unknown> = {},
): RenderedPush {
  const definition = TEMPLATES[template];
  if (definition === undefined) {
    throw new RangeError(`Unknown push template: ${String(template)}`);
  }
  const safe = validatedParams(template, params);
  return {
    title: definition.title[locale],
    body: definition.body[locale](safe),
  };
}
