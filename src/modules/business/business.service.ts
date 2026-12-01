import { BillingFrequency } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { LGA_CONFIG } from "../../config/lga.config";
import { NotificationTemplates, interpolate } from "../../config/notification.template";
import { sendSms } from "../notification/sms.service";
import { sendEmail } from "../notification/email.service";
import { normalizeNgPhone } from "../services/foCollection.controller";

/**
 * Public portal origin for payment links sent by SMS and email. Same
 * resolution as the FO collection flow: APP_URL is canonical,
 * FRONTEND_URL and PAYSTACK_CALLBACK_URL are the fallbacks.
 */
export const portalBaseUrl = (): string =>
  (process.env.APP_URL || process.env.FRONTEND_URL || process.env.PAYSTACK_CALLBACK_URL || "").replace(
    /\/$/,
    "",
  );

/** Advance a date by one billing period of the given frequency. */
export const addBillingPeriod = (
  from: Date,
  frequency: BillingFrequency | null | undefined,
): Date | null => {
  if (!frequency) return null;
  const next = new Date(from);
  if (frequency === "WEEKLY") next.setDate(next.getDate() + 7);
  else if (frequency === "MONTHLY") next.setMonth(next.getMonth() + 1);
  else if (frequency === "YEARLY") next.setFullYear(next.getFullYear() + 1);
  return next;
};

/**
 * Businesses that need attention now: an unpaid invoice is outstanding,
 * or the next due date has arrived with no invoice raised for the new
 * cycle. Shared by the staff due list and the automatic reminder job.
 *
 * An invoice counts as unpaid while its paymentStatus is "pending":
 * partial payments never move an invoice off "pending" in this system
 * (the FO record flow keeps the status, the gateway flow settles in
 * full or not at all), so pending is the complete unpaid set.
 */
export const getDueBusinesses = async (now: Date = new Date()) => {
  const businesses = await prisma.business.findMany({
    where: { isActive: true },
    include: {
      service: {
        select: {
          id: true,
          code: true,
          name: true,
          billingFrequency: true,
          feeConfig: { select: { amount: true } },
        },
      },
      applications: {
        where: { invoice: { paymentStatus: "pending" } },
        orderBy: { createdAt: "desc" },
        include: { invoice: true },
      },
    },
    orderBy: { businessName: "asc" },
  });

  const rows = [];
  for (const business of businesses) {
    const { applications, ...rest } = business as any;
    const unpaidInvoice =
      (applications ?? []).find((app: any) => app.invoice)?.invoice ?? null;
    const dueDateReached = business.nextDueAt
      ? business.nextDueAt <= now
      : false;
    if (!unpaidInvoice && !dueDateReached) continue;

    const anchor = unpaidInvoice
      ? new Date(
          Math.max(
            business.nextDueAt?.getTime() ?? 0,
            new Date(unpaidInvoice.createdAt).getTime(),
          ),
        )
      : (business.nextDueAt as Date);
    const daysOverdue = Math.max(
      0,
      Math.floor((now.getTime() - anchor.getTime()) / (24 * 60 * 60 * 1000)),
    );

    rows.push({
      business: rest,
      unpaidInvoice: unpaidInvoice
        ? {
            id: unpaidInvoice.id,
            invoiceNumber: unpaidInvoice.invoiceNumber,
            amount: unpaidInvoice.amount,
            paymentStatus: unpaidInvoice.paymentStatus,
            createdAt: unpaidInvoice.createdAt,
          }
        : null,
      needsInvoice: !unpaidInvoice,
      daysOverdue,
    });
  }

  rows.sort((a, b) => b.daysOverdue - a.daysOverdue);
  return rows;
};

/**
 * Send the payment-due reminder for one unpaid invoice: SMS to the
 * business phone, email when the business has one. Every attempted
 * channel is written to the reminder log with the trigger that caused
 * it, so the chase history is auditable and the automatic job can see
 * what it already sent.
 */
export const sendBusinessReminder = async (
  business: any,
  invoice: { id: string; invoiceNumber: string; amount: unknown },
  trigger: "manual" | "auto",
  sentById: string | null,
) => {
  const template = NotificationTemplates.business.paymentReminder;
  const vars: Record<string, string> = {
    business_name: business.businessName,
    contact_name: business.contactName,
    service_name: business.service?.name ?? "",
    amount: Number(invoice.amount).toLocaleString("en-NG"),
    invoice_number: invoice.invoiceNumber,
    pay_link: `${portalBaseUrl()}/pay/${invoice.invoiceNumber}`,
    lga_name: LGA_CONFIG.fullName,
  };

  let smsSuccess = false;
  const to = normalizeNgPhone(String(business.phone ?? ""));
  if (to) {
    const sms = await sendSms({ to, message: interpolate(template.sms, vars) });
    smsSuccess = sms.success;
  }
  await prisma.businessReminderLog.create({
    data: {
      businessId: business.id,
      invoiceId: invoice.id,
      channel: "sms",
      trigger,
      sentById,
      status: smsSuccess ? "sent" : "failed",
    },
  });

  let email: { success: boolean } | null = null;
  if (business.email) {
    const sent = await sendEmail({
      to: business.email,
      subject: interpolate(template.emailSubject, vars),
      html: interpolate(template.emailHtml, vars),
    });
    email = { success: sent.success };
    await prisma.businessReminderLog.create({
      data: {
        businessId: business.id,
        invoiceId: invoice.id,
        channel: "email",
        trigger,
        sentById,
        status: sent.success ? "sent" : "failed",
      },
    });
  }

  return { sms: { success: smsSuccess }, email };
};

/**
 * Welcome message for a newly registered business: SMS always, email
 * when the business gave one. Best effort by design; a failed send
 * never rolls back the registration.
 */
export const sendBusinessWelcome = async (business: any) => {
  const template = NotificationTemplates.business.welcome;
  const vars: Record<string, string> = {
    business_name: business.businessName,
    contact_name: business.contactName,
    service_name: business.service?.name ?? "",
    lga_name: LGA_CONFIG.fullName,
  };

  const to = normalizeNgPhone(String(business.phone ?? ""));
  if (to) {
    await sendSms({ to, message: interpolate(template.sms, vars) });
  }
  if (business.email) {
    await sendEmail({
      to: business.email,
      subject: interpolate(template.emailSubject, vars),
      html: interpolate(template.emailHtml, vars),
    });
  }
};

/**
 * Stamp a business paid when one of its invoices settles in full, and
 * roll its next due date forward by the service billing frequency.
 * Called from the payment confirmation paths. Never throws: a failure
 * here must not break the confirmation that called it.
 */
export const markBusinessInvoicePaid = async (invoiceId: string): Promise<void> => {
  try {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        application: { select: { businessId: true } },
      },
    });
    const businessId = invoice?.application?.businessId;
    if (!businessId) return;

    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        service: { select: { billingFrequency: true } },
      },
    });
    if (!business) return;

    const now = new Date();
    await prisma.business.update({
      where: { id: businessId },
      data: {
        lastPaidAt: now,
        nextDueAt: addBillingPeriod(now, business.service?.billingFrequency ?? null),
      },
    });
  } catch (err) {
    console.error("[business] markBusinessInvoicePaid failed:", err);
  }
};
