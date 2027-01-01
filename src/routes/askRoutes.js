// A shop's side of Ask GearGrid. The shop and the person always come from the login.
import express from "express";
import rateLimit from "express-rate-limit";
import { protect } from "../middlewares/authMiddleware.js";
import { requireFeature } from "../middlewares/planMiddleware.js";
import { getTenantPlan } from "../services/planService.js";
import * as ask from "../services/askService.js";
import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/AppError.js";

const router = express.Router();
router.use(protect);
router.use((req, res, next) => (req.user?.tenantDbName ? next() : next(new AppError("Please sign in to your shop.", 403))));

const who = (req) => ({ dbName: req.user.tenantDbName, userId: Number(req.user.userId), support: Boolean(req.user.isImpersonation) });
const send = (handler, status = 200) => catchAsync(async (req, res) => res.status(status).json({ status: "success", data: await handler(req) }));
const questionId = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new AppError("Question not found.", 404);
  return id;
};

const sendLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.user.tenantDbName}:${req.user.userId}`,
  message: { status: "fail", message: "Too many messages. Please wait a few minutes." },
});

const askOn = requireFeature("ask_geargrid");

// Open to every plan: an upgrade request can still be answered when asking is switched off.
router.get("/", send(async (req) => {
  const plan = await getTenantPlan(req.user.tenantDbName);
  return ask.getShopAsk({ ...who(req), enabled: plan?.features?.ask_geargrid !== false });
}));
router.post("/seen", send((req) => ask.markSeen(who(req))));
router.post("/questions", askOn, sendLimiter, send((req) => ask.sendQuestion({ ...who(req), key: req.get("Idempotency-Key"), input: req.body ?? {} }), 201));
router.post("/questions/:id/follow-up", askOn, sendLimiter, send((req) => ask.sendFollowUp({ ...who(req), questionId: questionId(req), key: req.get("Idempotency-Key"), input: req.body ?? {} }), 201));
router.post("/questions/:id/cancel", send((req) => ask.cancelQuestion({ ...who(req), questionId: questionId(req) })));
router.post("/upgrade", sendLimiter, send((req) => ask.requestUpgrade({ ...who(req), input: req.body ?? {} }), 201));
router.put("/staff", askOn, send((req) => ask.setStaffCanAsk({ ...who(req), allowed: req.body?.staff_can_ask })));

export default router;
