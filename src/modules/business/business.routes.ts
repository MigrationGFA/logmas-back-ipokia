import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware";
import {
  createBusiness,
  generateBusinessInvoice,
  getBusiness,
  listBoServices,
  listBusinesses,
  listDueBusinesses,
  remindBusiness,
  runDueRemindersJob,
  updateBusiness,
} from "./business.controller";

const router = Router();

// Static segments first, so they are never swallowed by /:id.
router.get("/bo-services", requireAuth, listBoServices);
router.get("/due", requireAuth, listDueBusinesses);

router.post("/", requireAuth, createBusiness);
router.get("/", requireAuth, listBusinesses);
router.get("/:id", requireAuth, getBusiness);
router.patch("/:id", requireAuth, updateBusiness);
router.post("/:id/invoices", requireAuth, generateBusinessInvoice);
router.post("/:id/remind", requireAuth, remindBusiness);

export default router;

/**
 * Machine-to-machine jobs. No user session: the caller authenticates
 * with the x-job-secret header checked against JOB_SECRET. The cPanel
 * cron calls POST /api/v1/jobs/due-reminders once a day.
 */
export const jobRoutes = Router();
jobRoutes.post("/due-reminders", runDueRemindersJob);
