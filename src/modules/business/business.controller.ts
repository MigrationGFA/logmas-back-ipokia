import { Request, Response, NextFunction } from "express";
import { CacType, Role } from "@prisma/client";
import { sendSuccess, sendError } from "../../utils/response";
import { prisma } from "../../utils/prisma";
import { generateReference } from "../../utils/generators";
import { LGA_CONFIG } from "../../config/lga.config";
import { sendSms } from "../notification/sms.service";
import { sendEmail } from "../notification/email.service";
import { normalizeNgPhone } from "../services/foCollection.controller";
import {
  getDueBusinesses,
  portalBaseUrl,
  sendBusinessReminder,
  sendBusinessWelcome,
} from "./business.service";

// Staff who may write business records and raise invoices. Read access
// adds sub_admin (read-only) and the auditor.
const WRITE_ROLES: Role[] = ["field_officer", "treasurer", "lga_admin", "super_admin"];
const READ_ROLES: Role[] = [...WRITE_ROLES, "sub_admin", "auditor"];
const BO_SERVICE_ROLES: Role[] = [...WRITE_ROLES, "sub_admin"];

/**
 * GET /api/v1/businesses/bo-services
 *
 * The treasurer's active business-owner services, with the fixed price
 * from each fee config, for the business registration and invoice
 * forms. BO services never appear in the public catalogue.
 */
export const listBoServices = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const role = req.user!.role as Role;
    if (!BO_SERVICE_ROLES.includes(role)) {
      return sendError(res, "You cannot view business owner services", "FORBIDDEN", null, 403);
    }

    const services = await prisma.service.findMany({
      where: { boOnly: true, isActive: true },
      select: {
        id: true,
        code: true,
        name: true,
        billingFrequency: true,
        feeConfig: { select: { amount: true } },
      },
      orderBy: { name: "asc" },
    });

    return sendSuccess(res, services);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/businesses
 *
 * Register a business under one BO-only service. The business has no
 * portal account: the record is the LGA's billing contact, its first
 * cycle is due immediately (nextDueAt is set to now), and it gets the
 * welcome message on its phone (and email, when one was given).
 */
export const createBusiness = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const callerId = req.user!.id;
    const role = req.user!.role as Role;
    if (!WRITE_ROLES.includes(role)) {
      return sendError(res, "You cannot register businesses", "FORBIDDEN", null, 403);
    }

    const {
      businessName,
      contactName,
      phone,
      email,
      alternatePhone,
      address,
      wardId,
      natureOfBusiness,
      cacType,
      cacNumber,
      tin,
      serviceId,
    } = req.body || {};

    if (!businessName || !contactName || !phone || !address || !natureOfBusiness || !serviceId) {
      return sendError(
        res,
        "Missing required fields: businessName, contactName, phone, address, natureOfBusiness, serviceId",
        "VALIDATION_ERROR",
        null,
        400,
      );
    }

    const normalizedPhone = normalizeNgPhone(String(phone));
    if (!normalizedPhone) {
      return sendError(
        res,
        "Enter a valid Nigerian phone number for the business",
        "VALIDATION_ERROR",
        null,
        400,
      );
    }

    if (
      cacType !== undefined &&
      cacType !== null &&
      !Object.values(CacType).includes(cacType)
    ) {
      return sendError(res, "Invalid CAC type", "VALIDATION_ERROR", null, 400);
    }

    const service = await prisma.service.findUnique({
      where: { id: String(serviceId) },
      select: { id: true, name: true, boOnly: true, isActive: true },
    });
    if (!service || !service.boOnly || !service.isActive) {
      return sendError(
        res,
        "Select an active business owner service for this business",
        "VALIDATION_ERROR",
        null,
        400,
      );
    }

    if (wardId) {
      const ward = await prisma.ward.findUnique({
        where: { id: String(wardId) },
        select: { id: true },
      });
      if (!ward) {
        return sendError(res, "Ward not found", "VALIDATION_ERROR", null, 400);
      }
    }

    const business = await prisma.business.create({
      data: {
        businessName: String(businessName),
        contactName: String(contactName),
        phone: normalizedPhone,
        email: email ? String(email) : null,
        alternatePhone: alternatePhone ? String(alternatePhone) : null,
        address: String(address),
        wardId: wardId ? String(wardId) : null,
        natureOfBusiness: String(natureOfBusiness),
        cacType: (cacType as CacType) || "NONE",
        cacNumber: cacNumber ? String(cacNumber) : null,
        tin: tin ? String(tin) : null,
        serviceId: service.id,
        createdById: callerId,
        nextDueAt: new Date(),
      },
      include: { service: true },
    });

    await prisma.auditLog.create({
      data: {
        action: "business_created",
        entity: "Business",
        entityId: business.id,
        userId: callerId,
        details: {
          businessName: business.businessName,
          serviceId: service.id,
          serviceName: service.name,
          phone: business.phone,
        } as any,
      },
    });

    // Welcome message, best effort: a failed send never fails the
    // registration; the record carries the contact details either way.
    try {
      await sendBusinessWelcome(business);
    } catch (welcomeErr) {
      console.error("[business] welcome message failed:", welcomeErr);
    }

    return sendSuccess(res, business, "Business registered successfully", 201);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/businesses
 *
 * The business directory, paginated, with each business's outstanding
 * balance computed from its unpaid invoices.
 */
export const listBusinesses = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const role = req.user!.role as Role;
    if (!READ_ROLES.includes(role)) {
      return sendError(res, "You cannot view businesses", "FORBIDDEN", null, 403);
    }

    const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
    const limit = Math.min(
      100,
      Math.max(1, parseInt(String(req.query.limit ?? "25"), 10) || 25),
    );
    const search = String(req.query.search ?? "").trim();

    const where: any = {};
    if (search) {
      where.OR = [
        { businessName: { contains: search, mode: "insensitive" } },
        { contactName: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
      ];
    }

    const [businesses, total] = await Promise.all([
      prisma.business.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          service: {
            select: {
              id: true,
              name: true,
              billingFrequency: true,
              feeConfig: { select: { amount: true } },
            },
          },
          ward: { select: { id: true, name: true } },
          createdBy: { select: { firstName: true, lastName: true } },
        },
      }),
      prisma.business.count({ where }),
    ]);

    const ids = businesses.map((b) => b.id);
    const unpaidApplications = ids.length
      ? await prisma.application.findMany({
          where: {
            businessId: { in: ids },
            invoice: { paymentStatus: "pending" },
          },
          select: {
            businessId: true,
            invoice: { select: { amount: true } },
          },
        })
      : [];

    const totals = new Map<string, { unpaidCount: number; outstandingAmount: number }>();
    for (const app of unpaidApplications) {
      if (!app.businessId || !app.invoice) continue;
      const entry = totals.get(app.businessId) ?? { unpaidCount: 0, outstandingAmount: 0 };
      entry.unpaidCount += 1;
      entry.outstandingAmount += Number(app.invoice.amount);
      totals.set(app.businessId, entry);
    }

    const rows = businesses.map((business) => ({
      ...business,
      unpaidCount: totals.get(business.id)?.unpaidCount ?? 0,
      outstandingAmount: totals.get(business.id)?.outstandingAmount ?? 0,
    }));

    return sendSuccess(res, {
      data: rows,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/businesses/:id
 *
 * One business with its service, ward and creator, its full invoice
 * history (through its applications), and its recent reminder log.
 */
export const getBusiness = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const role = req.user!.role as Role;
    if (!READ_ROLES.includes(role)) {
      return sendError(res, "You cannot view businesses", "FORBIDDEN", null, 403);
    }

    const business = await prisma.business.findUnique({
      where: { id: String(req.params.id) },
      include: {
        service: { include: { feeConfig: true } },
        ward: true,
        createdBy: { select: { id: true, firstName: true, lastName: true } },
        applications: {
          orderBy: { createdAt: "desc" },
          include: {
            invoice: true,
            service: { select: { name: true } },
          },
        },
        reminders: {
          orderBy: { createdAt: "desc" },
          take: 20,
          include: { sentBy: { select: { firstName: true, lastName: true } } },
        },
      },
    });

    if (!business) {
      return sendError(res, "Business not found", "NOT_FOUND", null, 404);
    }

    return sendSuccess(res, business);
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/v1/businesses/:id
 *
 * Update a business record, including moving it to another active
 * BO-only service (the treasurer may re-tailor a business's billing).
 */
export const updateBusiness = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const role = req.user!.role as Role;
    if (!WRITE_ROLES.includes(role)) {
      return sendError(res, "You cannot update businesses", "FORBIDDEN", null, 403);
    }

    const id = String(req.params.id);
    const existing = await prisma.business.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      return sendError(res, "Business not found", "NOT_FOUND", null, 404);
    }

    const {
      businessName,
      contactName,
      phone,
      email,
      alternatePhone,
      address,
      wardId,
      natureOfBusiness,
      cacType,
      cacNumber,
      tin,
      isActive,
      serviceId,
    } = req.body || {};

    const data: any = {};
    if (businessName !== undefined) data.businessName = String(businessName);
    if (contactName !== undefined) data.contactName = String(contactName);
    if (phone !== undefined) {
      const normalizedPhone = normalizeNgPhone(String(phone));
      if (!normalizedPhone) {
        return sendError(
          res,
          "Enter a valid Nigerian phone number for the business",
          "VALIDATION_ERROR",
          null,
          400,
        );
      }
      data.phone = normalizedPhone;
    }
    if (email !== undefined) data.email = email ? String(email) : null;
    if (alternatePhone !== undefined)
      data.alternatePhone = alternatePhone ? String(alternatePhone) : null;
    if (address !== undefined) data.address = String(address);
    if (natureOfBusiness !== undefined) data.natureOfBusiness = String(natureOfBusiness);
    if (cacType !== undefined) {
      if (!Object.values(CacType).includes(cacType)) {
        return sendError(res, "Invalid CAC type", "VALIDATION_ERROR", null, 400);
      }
      data.cacType = cacType;
    }
    if (cacNumber !== undefined) data.cacNumber = cacNumber ? String(cacNumber) : null;
    if (tin !== undefined) data.tin = tin ? String(tin) : null;
    if (isActive !== undefined) data.isActive = isActive === true;
    if (wardId !== undefined) {
      if (wardId) {
        const ward = await prisma.ward.findUnique({
          where: { id: String(wardId) },
          select: { id: true },
        });
        if (!ward) {
          return sendError(res, "Ward not found", "VALIDATION_ERROR", null, 400);
        }
        data.wardId = String(wardId);
      } else {
        data.wardId = null;
      }
    }
    if (serviceId !== undefined) {
      const service = await prisma.service.findUnique({
        where: { id: String(serviceId) },
        select: { id: true, boOnly: true, isActive: true },
      });
      if (!service || !service.boOnly || !service.isActive) {
        return sendError(
          res,
          "Select an active business owner service for this business",
          "VALIDATION_ERROR",
          null,
          400,
        );
      }
      data.serviceId = service.id;
    }

    const business = await prisma.business.update({
      where: { id },
      data,
      include: { service: true },
    });

    return sendSuccess(res, business, "Business updated successfully");
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/businesses/:id/invoices
 *
 * Raise one invoice for a business at its service's fixed treasurer
 * price, on the FO collection machinery: an application plus its
 * invoice, with the business as the billed party on the record. The
 * business is then sent the payment instructions in the chosen
 * channel, exactly like an FO collection: a card pay link, or the LGA
 * collection account details for a transfer.
 */
export const generateBusinessInvoice = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const callerId = req.user!.id;
    const role = req.user!.role as Role;
    if (!WRITE_ROLES.includes(role)) {
      return sendError(res, "You cannot raise business invoices", "FORBIDDEN", null, 403);
    }

    const business = await prisma.business.findUnique({
      where: { id: String(req.params.id) },
      include: { service: { include: { feeConfig: true } } },
    });
    if (!business) {
      return sendError(res, "Business not found", "NOT_FOUND", null, 404);
    }

    const service = business.service;
    const amount = service.feeConfig ? Number(service.feeConfig.amount) : NaN;
    if (!service.feeConfig || !amount || amount <= 0) {
      return sendError(
        res,
        "The treasurer has not set a price for this service yet",
        "BAD_REQUEST",
        null,
        400,
      );
    }

    const channel = req.body?.channel === "card" ? "card" : "transfer";

    const formData = {
      _boInvoice: true,
      businessId: business.id,
      businessName: business.businessName,
      payerName: business.contactName,
      phone: business.phone,
      email: business.email,
      merchantName: business.businessName,
      location: business.address,
      amountPaid: amount,
      serviceName: service.name,
      paymentChannel: channel,
    };

    const result = await prisma.$transaction(async (tx) => {
      const application = await tx.application.create({
        data: {
          applicationNumber: generateReference(`${LGA_CONFIG.shortCode}-APP`),
          serviceId: service.id,
          feeAmount: amount,
          status: "submitted",
          formData: formData as any,
          businessId: business.id,
          applicantId: callerId,
          createdById: callerId,
        },
      });

      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber: generateReference(`${LGA_CONFIG.shortCode}-INV`),
          applicationId: application.id,
          serviceId: service.id,
          amount,
          paymentStatus: "pending",
          createdById: callerId,
        },
      });

      await tx.business.update({
        where: { id: business.id },
        data: { lastInvoiceAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          action: "invoice_created",
          entity: "BusinessInvoice",
          entityId: application.id,
          userId: callerId,
          details: {
            businessId: business.id,
            businessName: business.businessName,
            serviceName: service.name,
            amount,
            invoiceNumber: invoice.invoiceNumber,
            channel,
          } as any,
        },
      });

      return { application, invoice };
    });

    // Send the payment instructions, best effort like an FO collection:
    // a failed SMS (or no account saved yet, for transfers) never fails
    // the invoice; the business page carries a resend path.
    let smsSent = false;
    try {
      const to = normalizeNgPhone(String(business.phone));
      const officer = await prisma.user.findUnique({
        where: { id: callerId },
        select: { phone: true },
      });
      const officerLine = `After payment, please send your receipt to your field officer${officer?.phone ? ` on ${officer.phone}` : ""}.`;
      const head = [
        LGA_CONFIG.fullName,
        `Invoice: ${result.invoice.invoiceNumber}`,
        `Service: ${service.name}`,
        `Amount: NGN ${amount.toLocaleString("en-NG")}`,
        "",
      ];
      let lines: string[] | null = null;
      if (channel === "card") {
        lines = [
          ...head,
          "Pay by card:",
          `${portalBaseUrl()}/pay/${result.invoice.invoiceNumber}`,
          "",
          officerLine,
        ];
      } else {
        const bankAccount = await prisma.lgaBankAccount.findFirst({
          orderBy: { createdAt: "asc" },
        });
        if (bankAccount) {
          lines = [
            ...head,
            "Pay to:",
            bankAccount.bankName,
            `Acct No: ${bankAccount.accountNumber}`,
            `Acct Name: ${bankAccount.accountName}`,
            "",
            officerLine,
          ];
        }
      }
      if (lines && to) {
        const sms = await sendSms({ to, message: lines.join("\n") });
        smsSent = sms.success;
      }
      if (lines && business.email) {
        await sendEmail({
          to: business.email,
          subject: `Invoice ${result.invoice.invoiceNumber} - ${service.name}`,
          html: `
<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1a1a1a; line-height: 1.6;">
  <h2>${LGA_CONFIG.fullName}</h2>
  <p>Hello ${business.businessName}, an invoice has been raised for your ${service.name} service.</p>
  <p>${lines.slice(1).join("<br>")}</p>
</div>`,
        });
      }
    } catch (notifyErr) {
      console.error("[business] invoice instructions failed:", notifyErr);
    }

    return sendSuccess(
      res,
      { application: result.application, invoice: result.invoice, smsSent },
      smsSent
        ? channel === "card"
          ? "Invoice generated. The payment link was sent to the business by SMS."
          : "Invoice generated. Payment details sent to the business by SMS."
        : "Invoice generated. Open the business record to resend the payment instructions.",
    );
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/businesses/:id/remind
 *
 * Manually send the payment-due reminder for the business's latest
 * unpaid invoice, by SMS and email, logged as a manual send.
 */
export const remindBusiness = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const callerId = req.user!.id;
    const role = req.user!.role as Role;
    if (!WRITE_ROLES.includes(role)) {
      return sendError(res, "You cannot send business reminders", "FORBIDDEN", null, 403);
    }

    const business = await prisma.business.findUnique({
      where: { id: String(req.params.id) },
      include: { service: true },
    });
    if (!business) {
      return sendError(res, "Business not found", "NOT_FOUND", null, 404);
    }

    const invoice = await prisma.invoice.findFirst({
      where: {
        paymentStatus: "pending",
        application: { businessId: business.id },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!invoice) {
      return sendError(
        res,
        "Generate an invoice for this business first, then send the reminder",
        "BAD_REQUEST",
        null,
        400,
      );
    }

    const result = await sendBusinessReminder(business, invoice, "manual", callerId);
    return sendSuccess(res, result, "Reminder sent");
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/businesses/due
 *
 * Businesses due or overdue: an unpaid invoice outstanding, or the
 * next due date reached with no invoice raised for the new cycle.
 */
export const listDueBusinesses = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const role = req.user!.role as Role;
    if (!READ_ROLES.includes(role)) {
      return sendError(res, "You cannot view due businesses", "FORBIDDEN", null, 403);
    }

    const due = await getDueBusinesses();
    return sendSuccess(res, due);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/jobs/due-reminders
 *
 * The automatic reminder run, called by the cPanel cron with the
 * x-job-secret header. No user session: the shared secret is the only
 * credential. For every due business with an unpaid invoice it sends
 * the payment-due reminder, unless an automatic reminder for that
 * same invoice already went out within the last 7 days.
 */
export const runDueRemindersJob = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const configuredSecret = process.env.JOB_SECRET;
    if (!configuredSecret) {
      return sendError(
        res,
        "JOB_SECRET is not configured",
        "SERVICE_UNAVAILABLE",
        null,
        503,
      );
    }
    if (req.headers["x-job-secret"] !== configuredSecret) {
      return sendError(res, "Invalid job secret", "FORBIDDEN", null, 403);
    }

    const due = await getDueBusinesses();
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    let checked = 0;
    let sent = 0;
    let skipped = 0;

    for (const row of due) {
      if (!row.unpaidInvoice) continue;
      checked += 1;

      const recentAuto = await prisma.businessReminderLog.findFirst({
        where: {
          businessId: row.business.id,
          invoiceId: row.unpaidInvoice.id,
          trigger: "auto",
          createdAt: { gte: sevenDaysAgo },
        },
        select: { id: true },
      });
      if (recentAuto) {
        skipped += 1;
        continue;
      }

      const result = await sendBusinessReminder(
        row.business,
        row.unpaidInvoice,
        "auto",
        null,
      );
      if (result.sms.success || result.email?.success) sent += 1;
      else skipped += 1;
    }

    return sendSuccess(res, { checked, sent, skipped }, "Due reminders processed");
  } catch (err) {
    next(err);
  }
};
