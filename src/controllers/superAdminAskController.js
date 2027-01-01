import * as ask from "../services/askService.js";
import catchAsync from "../utils/catchAsync.js";

const send = (handler) => catchAsync(async (req, res) => res.status(200).json({ status: "success", data: await handler(req) }));
const admin = (req) => req.superAdmin.superAdminId;

export const waiting = send(() => ask.waitingCount());
export const list = send((req) => ask.listForConsole(req.query));
export const answer = send((req) => ask.answerQuestion({ superAdminId: admin(req), questionId: Number(req.params.id), answer: req.body?.answer }));
export const decline = send((req) => ask.declineQuestion({ superAdminId: admin(req), questionId: Number(req.params.id), reason: req.body?.reason }));
export const getSettings = send(() => ask.getSettings());
export const saveSettings = send((req) => ask.saveSettings(req.body, admin(req)));
export const credits = send((req) => ask.creditsForShop({ tenantId: req.params.id }));
export const grant = send((req) => ask.grantCredits({ superAdminId: admin(req), tenantId: req.params.id, amount: req.body?.amount, reason: req.body?.reason }));
