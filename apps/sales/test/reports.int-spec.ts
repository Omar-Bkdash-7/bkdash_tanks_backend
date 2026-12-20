import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { configureMoney } from '@bkdash/money';
import { OutboxService } from '@bkdash/outbox';
import { startPostgres, type StartedPostgres } from '@bkdash/testing';

import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { CustomerReportsService } from '../src/reports/customer-reports.service.js';
import { OpeningBalanceService } from '../src/reports/opening-balance.service.js';
import { ReconciliationService } from '../src/reports/reconciliation.service.js';
import { CustomerPaymentsService } from '../src/payments/customer-payments.service.js';

const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const ACTOR = { userId: '0190f0aa-0000-7000-8000-0000000000ee' };
const TODAY = '2026-03-02';

configureMoney({
  base: { code: 'SYP', decimals: 0 },
  secondary: { code: 'USD', decimals: 2 },
});

/**
 * M4.10 verification of docs/tasks/m4.md (08-sales.md `customer_ledger_entries`,
 * rules 1, 7 and 8, flow 5 of 13-flows.md): the per-currency statement and its
 * CSV export, the aging buckets, the current exposure, the go-live opening
 * balance and the job that repairs `paidAmount`/`paymentStatus` from the
 * allocations.
 */
describe('customer statements, aging and opening balances (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let reports: CustomerReportsService;
  let openings: OpeningBalanceService;
  let reconciliation: ReconciliationService;
  let payments: CustomerPaymentsService;
  let postgres: StartedPostgres;

  let sequence = 0;

  async function newCustomer(
    code: string,
    name: string,
    creditLimitBase: string | null = null,
  ): Promise<string> {
    const customer = await prisma.customer.create({
      data: {
        code,
        type: 'RETAIL',
        status: 'ACTIVE',
        name,
        ...(creditLimitBase === null ? {} : { creditLimitBase }),
      },
      select: { id: true },
    });
    return customer.id;
  }

  async function entry(input: {
    customerId: string;
    currency: 'SYP' | 'USD';
    amount: string;
    fxRate?: string;
    entryType:
      | 'OPENING_BALANCE'
      | 'INVOICE'
      | 'PAYMENT'
      | 'RETURN_CREDIT'
      | 'PAYMENT_VOID'
      | 'INVOICE_CANCEL';
    businessDate: string;
    key: string;
    occurredAt?: string;
  }): Promise<void> {
    const fxRate = input.fxRate ?? '1';
    await prisma.customerLedgerEntry.create({
      data: {
        customerId: input.customerId,
        currency: input.currency,
        amount: input.amount,
        fxRate,
        baseAmount: (Number(input.amount) * Number(fxRate)).toFixed(2),
        entryType: input.entryType,
        sourceType: 'Test',
        businessDate: new Date(`${input.businessDate}T00:00:00Z`),
        ...(input.occurredAt === undefined
          ? {}
          : { occurredAt: new Date(input.occurredAt) }),
        idempotencyKey: input.key,
      },
    });
  }

  async function makeInvoice(options: {
    customerId: string;
    total: string;
    currency?: string;
    fxRate?: string;
    invoiceDate?: string;
    dueDate?: string | null;
    status?: 'CONFIRMED' | 'CANCELLED';
    paidAmount?: string;
    paymentStatus?: 'UNPAID' | 'PARTIAL' | 'PAID';
  }): Promise<string> {
    sequence += 1;
    const currency = options.currency ?? 'SYP';
    const fxRate = options.fxRate ?? '1';
    const total = options.total;
    const invoice = await prisma.invoice.create({
      data: {
        invoiceNo: `FIX-2026-${String(sequence).padStart(6, '0')}`,
        customerId: options.customerId,
        customerName: 'Test customer',
        status: options.status ?? 'CONFIRMED',
        currency,
        fxRate,
        invoiceDate: new Date(`${options.invoiceDate ?? TODAY}T00:00:00Z`),
        ...(options.dueDate === undefined || options.dueDate === null
          ? {}
          : { dueDate: new Date(`${options.dueDate}T00:00:00Z`) }),
        deliveryMethod: 'PICKUP',
        subtotal: total,
        total,
        totalBase: (Number(total) * Number(fxRate)).toFixed(2),
        paidAmount: options.paidAmount ?? '0',
        paymentStatus: options.paymentStatus ?? 'UNPAID',
      },
      select: { id: true },
    });
    return invoice.id;
  }

  beforeAll(async () => {
    postgres = await startPostgres();
    const migrated = spawnSync(
      process.execPath,
      ['scripts/prisma-loop.mjs', 'migrate-deploy', 'sales'],
      {
        cwd: repoRoot,
        env: { ...process.env, SALES_DATABASE_URL: postgres.url },
        encoding: 'utf8',
      },
    );
    if (migrated.status !== 0) {
      throw new Error(
        `prisma-loop migrate-deploy failed:\n${migrated.stdout}\n${migrated.stderr}`,
      );
    }

    const moduleRef = await Test.createTestingModule({
      imports: [PrismaModule.forRoot({ url: postgres.url })],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);

    reports = new CustomerReportsService(prisma);
    openings = new OpeningBalanceService(prisma);
    reconciliation = new ReconciliationService(prisma);
    payments = new CustomerPaymentsService({
      prisma,
      outbox: new OutboxService(),
      timeZone: 'Asia/Damascus',
    });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await postgres?.stop();
  });

  it('states one currency at a time, opening + window = closing', async () => {
    const customer = await newCustomer('C-0001', 'Al Noor Trading');
    await entry({
      customerId: customer,
      currency: 'SYP',
      amount: '100000',
      entryType: 'INVOICE',
      businessDate: '2026-03-01',
      key: 'S1',
    });
    await entry({
      customerId: customer,
      currency: 'SYP',
      amount: '-40000',
      entryType: 'PAYMENT',
      businessDate: '2026-03-02',
      key: 'S2',
    });
    await entry({
      customerId: customer,
      currency: 'SYP',
      amount: '-10000',
      entryType: 'RETURN_CREDIT',
      businessDate: '2026-03-03',
      key: 'S3',
    });
    await entry({
      customerId: customer,
      currency: 'USD',
      amount: '100',
      fxRate: '15000',
      entryType: 'INVOICE',
      businessDate: '2026-03-01',
      key: 'S4',
    });
    await entry({
      customerId: customer,
      currency: 'USD',
      amount: '-50',
      fxRate: '15000',
      entryType: 'PAYMENT',
      businessDate: '2026-03-02',
      key: 'S5',
    });

    const syp = await reports.statement({
      customerId: customer,
      currency: 'SYP',
      from: '2026-03-02',
      to: '2026-03-31',
      format: 'JSON',
    });
    expect(syp).toMatchObject({
      ok: true,
      customerName: 'Al Noor Trading',
      currency: 'SYP',
      openingBalance: '100000',
      closingBalance: '50000',
      format: 'JSON',
      csv: null,
    });
    if (!syp.ok) return;
    expect(syp.entries.map((row) => row.entryType)).toEqual([
      'PAYMENT',
      'RETURN_CREDIT',
    ]);
    // The manual calculation: 100,000 - 40,000 - 10,000.
    expect(syp.closingBalance).toBe('50000');

    // The whole history of the same customer in the other currency is its own
    // statement: 0 + 100 - 50, never merged with the SYP balance.
    const usd = await reports.statement({
      customerId: customer,
      currency: 'USD',
      format: 'JSON',
    });
    expect(usd).toMatchObject({
      ok: true,
      openingBalance: '0',
      closingBalance: '50',
    });

    const csv = await reports.statement({
      customerId: customer,
      currency: 'SYP',
      from: '2026-03-02',
      to: '2026-03-31',
      format: 'CSV',
    });
    expect(csv.ok).toBe(true);
    if (!csv.ok) return;
    const lines = csv.csv?.trimEnd().split('\n') ?? [];
    expect(lines[0]).toBe(
      'businessDate,entryType,sourceType,sourceId,amount,currency,balance',
    );
    expect(lines[1]?.endsWith(',-40000,SYP,60000')).toBe(true);
    expect(lines[2]?.endsWith(',-10000,SYP,50000')).toBe(true);

    expect(
      await reports.statement({
        customerId: '0190f0aa-0000-7000-8000-000000000000',
        currency: 'SYP',
        format: 'JSON',
      }),
    ).toEqual({ ok: false, reason: 'customer_not_found' });
    expect(
      await reports.statement({
        customerId: customer,
        currency: 'EUR',
        format: 'JSON',
      }),
    ).toEqual({ ok: false, reason: 'invalid_currency' });
  });

  it('pages the statement by keyset and keeps the running balance', async () => {
    const customer = await newCustomer('C-0011', 'Paged Customer');
    const entries = [
      { amount: '100', date: '2026-03-01', at: '2026-03-01T08:00:00.000Z' },
      { amount: '200', date: '2026-03-01', at: '2026-03-01T08:00:00.000Z' },
      { amount: '-50', date: '2026-03-02', at: '2026-03-02T09:00:00.000Z' },
      { amount: '75', date: '2026-03-03', at: '2026-03-03T10:00:00.000Z' },
      { amount: '-25', date: '2026-03-04', at: '2026-03-04T11:00:00.000Z' },
    ];
    for (const [index, row] of entries.entries()) {
      await entry({
        customerId: customer,
        currency: 'SYP',
        amount: row.amount,
        entryType: 'INVOICE',
        businessDate: row.date,
        occurredAt: row.at,
        key: `P${index}`,
      });
    }

    const collected: string[] = [];
    const pages: Array<{ opening: string; closing: string }> = [];
    let cursor: string | undefined;
    let guard = 0;
    do {
      const page = await reports.statement({
        customerId: customer,
        currency: 'SYP',
        format: 'JSON',
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.ok).toBe(true);
      if (!page.ok) return;
      collected.push(...page.entries.map((row) => row.entryId));
      pages.push({ opening: page.openingBalance, closing: page.closingBalance });
      cursor = page.nextCursor ?? undefined;
      guard += 1;
    } while (cursor !== undefined && guard < 10);

    expect(collected).toHaveLength(entries.length);
    expect(new Set(collected).size).toBe(entries.length);
    expect(pages).toEqual([
      { opening: '0', closing: '300' },
      { opening: '300', closing: '325' },
      { opening: '325', closing: '300' },
    ]);

    const csv = await reports.statement({
      customerId: customer,
      currency: 'SYP',
      format: 'CSV',
      limit: 2,
    });
    expect(csv.ok).toBe(true);
    if (!csv.ok) return;
    expect(csv.entries).toHaveLength(2);
    expect(csv.nextCursor).not.toBeNull();
    const lines = csv.csv?.trimEnd().split('\n') ?? [];
    expect(lines).toHaveLength(entries.length + 1);
    expect(lines.at(-1)?.endsWith(',-25,SYP,300')).toBe(true);
  });

  it('buckets what invoices still owe by how late it is', async () => {
    const customer = await newCustomer('C-0002', 'Homs Market');
    await makeInvoice({
      customerId: customer,
      total: '1000',
      dueDate: '2026-04-10',
    });
    await makeInvoice({
      customerId: customer,
      total: '2000',
      dueDate: '2026-03-20',
      paidAmount: '500',
      paymentStatus: 'PARTIAL',
    });
    await makeInvoice({
      customerId: customer,
      total: '3000',
      dueDate: '2026-02-15',
    });
    await makeInvoice({
      customerId: customer,
      total: '4000',
      dueDate: '2026-01-10',
    });
    await makeInvoice({
      customerId: customer,
      total: '5000',
      dueDate: '2025-12-01',
    });
    // Settled and cancelled invoices owe nothing.
    await makeInvoice({
      customerId: customer,
      total: '9000',
      dueDate: '2026-01-01',
      paidAmount: '9000',
      paymentStatus: 'PAID',
    });
    await makeInvoice({
      customerId: customer,
      total: '7000',
      dueDate: '2026-01-01',
      status: 'CANCELLED',
    });

    const aging = await reports.aging({
      customerId: customer,
      asOf: '2026-03-31',
    });
    expect(aging.ok).toBe(true);
    if (!aging.ok) return;
    expect(aging.rows).toHaveLength(5);
    expect(
      aging.rows.map((row) => [row.bucket, row.outstanding]),
    ).toEqual([
      ['DUE_90_PLUS', '5000'],
      ['DUE_61_90', '4000'],
      ['DUE_31_60', '3000'],
      ['DUE_1_30', '1500'],
      ['NOT_DUE', '1000'],
    ]);
    expect(aging.totals).toEqual([{ currency: 'SYP', outstanding: '14500' }]);
    expect(
      Object.fromEntries(
        aging.buckets.map((row) => [row.bucket, row.outstanding]),
      ),
    ).toEqual({
      DUE_90_PLUS: '5000',
      DUE_61_90: '4000',
      DUE_31_60: '3000',
      DUE_1_30: '1500',
      NOT_DUE: '1000',
    });
  });

  it('reports exposure in base with one rate and the headroom it leaves', async () => {
    const limited = await newCustomer('C-0003', 'Aleppo Supplies', '2000000');
    await entry({
      customerId: limited,
      currency: 'SYP',
      amount: '100000',
      entryType: 'INVOICE',
      businessDate: TODAY,
      key: 'E1',
    });
    await entry({
      customerId: limited,
      currency: 'USD',
      amount: '100',
      fxRate: '15000',
      entryType: 'INVOICE',
      businessDate: TODAY,
      key: 'E2',
    });

    const unlimited = await newCustomer('C-0004', 'Latakia Market');
    await entry({
      customerId: unlimited,
      currency: 'SYP',
      amount: '-25000',
      entryType: 'PAYMENT',
      businessDate: TODAY,
      key: 'E3',
    });

    const over = await newCustomer('C-0010', 'Over the limit', '1000');
    await entry({
      customerId: over,
      currency: 'SYP',
      amount: '2000',
      entryType: 'INVOICE',
      businessDate: TODAY,
      key: 'E4',
    });

    const result = await reports.exposure({ fxRate: '15000' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fxRate).toBe('15000');

    const byCode = Object.fromEntries(
      result.customers.map((row) => [row.code, row]),
    );
    expect(byCode['C-0003']).toMatchObject({
      exposureBase: '1600000',
      creditLimitBase: '2000000',
      headroomBase: '400000',
      overLimit: false,
    });
    expect(byCode['C-0003']?.balances).toEqual([
      { currency: 'SYP', amount: '100000' },
      { currency: 'USD', amount: '100' },
    ]);
    expect(byCode['C-0004']).toMatchObject({
      exposureBase: '-25000',
      creditLimitBase: null,
      headroomBase: null,
      overLimit: false,
    });
    expect(byCode['C-0010']).toMatchObject({
      exposureBase: '2000',
      creditLimitBase: '1000',
      headroomBase: '-1000',
      overLimit: true,
    });

    // A single customer is its own total, and carries the same numbers.
    const onlyLimited = await reports.exposure({
      customerId: limited,
      fxRate: '15000',
    });
    expect(onlyLimited).toMatchObject({
      ok: true,
      totalExposureBase: '1600000',
      customers: [{ exposureBase: '1600000' }],
    });

    // The secondary balance cannot be valued without a rate.
    expect(await reports.exposure({ customerId: limited })).toEqual({
      ok: false,
      reason: 'missing_fx_rate',
    });
    expect(await reports.exposure({ fxRate: '0' })).toEqual({
      ok: false,
      reason: 'invalid_fx_rate',
    });
    expect(
      await reports.exposure({
        customerId: '0190f0aa-0000-7000-8000-000000000000',
      }),
    ).toEqual({ ok: false, reason: 'customer_not_found' });
  });

  it('records one opening balance per customer and currency', async () => {
    const customer = await newCustomer('C-0005', 'Tartus Market');
    const opened = await openings.open({
      actor: ACTOR,
      customerId: customer,
      currency: 'SYP',
      amount: '250000',
      businessDate: '2026-01-01',
      note: 'go-live',
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.entry).toMatchObject({
      entryType: 'OPENING_BALANCE',
      amount: '250000',
      fxRate: '1',
      baseAmount: '250000',
      businessDate: '2026-01-01',
      sourceType: 'OpeningBalance',
      note: 'go-live',
    });

    expect(
      await openings.open({
        actor: ACTOR,
        customerId: customer,
        currency: 'SYP',
        amount: '1',
        businessDate: '2026-01-01',
      }),
    ).toEqual({ ok: false, reason: 'already_opened' });

    const usd = await openings.open({
      actor: ACTOR,
      customerId: customer,
      currency: 'USD',
      amount: '-100',
      fxRate: '15000',
      businessDate: '2026-01-01',
    });
    expect(usd.ok).toBe(true);
    if (!usd.ok) return;
    expect(usd.entry.baseAmount).toBe('-1500000');

    // A ledger that already moved needs the caller's explicit permission.
    const moved = await newCustomer('C-0006', 'Daraa Market');
    await entry({
      customerId: moved,
      currency: 'SYP',
      amount: '5000',
      entryType: 'INVOICE',
      businessDate: TODAY,
      key: 'O1',
    });
    expect(
      await openings.open({
        actor: ACTOR,
        customerId: moved,
        currency: 'SYP',
        amount: '120000',
        businessDate: '2026-01-01',
      }),
    ).toEqual({ ok: false, reason: 'entries_exist' });
    const late = await openings.open({
      actor: ACTOR,
      customerId: moved,
      currency: 'SYP',
      amount: '120000',
      businessDate: '2026-01-01',
      allowNonEmpty: true,
    });
    expect(late.ok).toBe(true);

    expect(
      await openings.open({
        actor: ACTOR,
        customerId: customer,
        currency: 'USD',
        amount: '1',
        businessDate: '2026-01-01',
      }),
    ).toEqual({ ok: false, reason: 'invalid_fx_rate' });
    expect(
      await openings.open({
        actor: ACTOR,
        customerId: customer,
        currency: 'EUR',
        amount: '1',
        businessDate: '2026-01-01',
      }),
    ).toEqual({ ok: false, reason: 'invalid_currency' });
    expect(
      await openings.open({
        actor: ACTOR,
        customerId: '0190f0aa-0000-7000-8000-000000000000',
        currency: 'SYP',
        amount: '1',
        businessDate: '2026-01-01',
      }),
    ).toEqual({ ok: false, reason: 'customer_not_found' });
  });

  it('repairs a deliberately changed paidAmount and paymentStatus', async () => {
    const customer = await newCustomer('C-0007', 'Sweida Market');
    const invoiceId = await makeInvoice({
      customerId: customer,
      total: '1000',
      dueDate: '2026-03-20',
    });

    const paid = await payments.create({
      actor: ACTOR,
      customerId: customer,
      paymentDate: '2026-03-04',
      tenderCurrency: 'SYP',
      tenderAmount: '400',
      settleCurrency: 'SYP',
      method: 'CASH',
    });
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.payment.allocations[0]?.invoiceId).toBe(invoiceId);

    // The damage: a cache that disagrees with the allocations.
    await prisma.invoice.update({
      where: { id: invoiceId },
      data: { paidAmount: '0', paymentStatus: 'UNPAID' },
    });

    const repaired = await reconciliation.reconcile({ customerId: customer });
    expect(repaired.checked).toBe(1);
    expect(repaired.repairs).toEqual([
      {
        invoiceId,
        invoiceNo: expect.stringMatching(/^FIX-2026-/),
        storedPaidAmount: '0',
        actualPaidAmount: '400',
        storedPaymentStatus: 'UNPAID',
        actualPaymentStatus: 'PARTIAL',
      },
    ]);
    const state = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { paidAmount: true, paymentStatus: true },
    });
    expect(state).toMatchObject({
      paidAmount: expect.anything(),
      paymentStatus: 'PARTIAL',
    });
    expect(state.paidAmount.toString()).toBe('400');

    // Idempotent: nothing left to repair.
    expect(
      await reconciliation.reconcile({ customerId: customer }),
    ).toMatchObject({ checked: 1, repairs: [] });
  });
});
