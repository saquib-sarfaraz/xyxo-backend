import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { me, search, suggested, updateMe, getUserStats } from "../controllers/userController.js";
import { requireAuth } from "../middleware/authMiddleware.js";
import { validate } from "../middleware/validateMiddleware.js";

const router = Router();

const discoveryLimiter = rateLimit({
  windowMs: 60_000,
  max: 45,
  standardHeaders: true,
  legacyHeaders: false
});

router.use(requireAuth);

router.get(
  "/search",
  discoveryLimiter,
  validate({
    query: z.object({
      q: z.string().min(1).optional(),
      page: z.coerce.number().int().min(1).max(100).optional(),
      limit: z.coerce.number().int().min(1).max(25).optional()
    })
  }),
  search
);
router.get(
  "/suggested",
  discoveryLimiter,
  validate({
    query: z.object({
      limit: z.coerce.number().int().min(1).max(20).optional()
    })
  }),
  suggested
);
router.get("/me", me);
router.get("/:id/stats", getUserStats);
router.patch(
  "/me",
  validate({
    body: z
      .object({
        name: z.string().min(1).max(80).optional(),
        avatar: z.string().max(2048).optional(),
        settings: z
          .object({
            theme: z.enum(["light", "dark", "system"]).optional(),
            allowFriendRequests: z.boolean().optional(),
            notificationsEnabled: z.boolean().optional(),
            musicEnabled: z.boolean().optional(),
            musicVolume: z
              .union([
                z.coerce.number().min(0).max(1),
                z.coerce
                  .number()
                  .int()
                  .min(0)
                  .max(100)
                  .transform((n) => n / 100)
              ])
              .optional()
          })
          .optional()
      })
      .strict()
  }),
  updateMe
);

export default router;
