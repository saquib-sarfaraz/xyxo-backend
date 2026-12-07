import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { accept, cancel, create, decline, list } from "../controllers/invitationController.js";
import { requireAuth } from "../middleware/authMiddleware.js";
import { validate } from "../middleware/validateMiddleware.js";

const router = Router();

const inviteLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false
});

router.use(requireAuth);

router.get("/", list);
router.post(
  "/",
  inviteLimiter,
  validate({
    body: z.object({
      recipientId: z.string().min(1),
      matchType: z.enum(["private", "ranked", "casual"]).optional(),
      roomCode: z.string().optional()
    })
  }),
  create
);
router.post(
  "/:invitationId/accept",
  inviteLimiter,
  validate({ params: z.object({ invitationId: z.string().min(1) }) }),
  accept
);
router.post(
  "/:invitationId/decline",
  inviteLimiter,
  validate({ params: z.object({ invitationId: z.string().min(1) }) }),
  decline
);
router.post(
  "/:invitationId/cancel",
  inviteLimiter,
  validate({ params: z.object({ invitationId: z.string().min(1) }) }),
  cancel
);

export default router;
