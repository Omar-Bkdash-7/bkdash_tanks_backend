import type { Locale } from '../mail/templates.js';

/**
 * The push templates of P0.7. Push payloads stay deliberately small and carry
 * no customer-linked data: no order number, order total, customer name, phone,
 * address or e-mail (docs/design/11-notification.md rule 6). Deep-link ids
 * travel in `data`, not in the visible text.
 */
export const PUSH_TEMPLATE_NAMES = [
  'CUSTOMER_APPROVED',
  'ORDER_REQUESTED',
  'ORDER_STATUS_CHANGED',
  'INVOICE_REJECTED',
  'ITEM_CREATED',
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
      ar: () => 'وصل طلب جديد يحتاج إلى مراجعة.',
      en: () => 'A new order needs review.',
    },
  },
  ORDER_STATUS_CHANGED: {
    title: { ar: 'تحديث حالة الطلب', en: 'Order status updated' },
    body: {
      ar: (params) => `حالة طلبك أصبحت الآن ${String(params['status'])}.`,
      en: (params) => `Your order status is now ${String(params['status'])}.`,
    },
  },
  INVOICE_REJECTED: {
    title: { ar: 'رفض فاتورة', en: 'Invoice rejected' },
    body: {
      ar: () => 'تعذر ترحيل فاتورة مبيعات؛ راجع الفواتير في لوحة التحكم.',
      en: () => 'A sales invoice could not be posted; review invoices in the dashboard.',
    },
  },
  ITEM_CREATED: {
    title: { ar: 'صنف جديد في الكتالوج', en: 'New item in the catalogue' },
    body: {
      ar: () => 'أضفنا صنفًا جديدًا. تصفّح الكتالوج لرؤيته وسعره.',
      en: () => 'A new item was added. Browse the catalogue to see it and its price.',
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
  if (template === 'ORDER_STATUS_CHANGED') {
    return { status: requireString(template, params, 'status') };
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
