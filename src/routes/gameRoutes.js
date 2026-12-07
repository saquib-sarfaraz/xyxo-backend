import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { create, get, join, listMine, move } from "../controllers/gameController.js";
import { requireAuth } from "../middleware/authMiddleware.js";
import { validate } from "../middleware/validateMiddleware.js";

const router = Router();
router.use(requireAuth);

const roomActionLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false
});

// Primary 10-digit numeric room codes; allow legacy 24-hex ObjectId for in-flight rooms.
const roomCodeParamSchema = z
  .string()
  .trim()
  .regex(/^([0-9]{10}|[0-9a-fA-F]{24})$/, "Room code must be a 10-digit number");

router.get("/", listMine);
router.post("/", roomActionLimiter, create);
router.get(
  "/:gameId",
  validate({ params: z.object({ gameId: roomCodeParamSchema }) }),
  get
);
router.post(
  "/:gameId/join",
  roomActionLimiter,
  validate({ params: z.object({ gameId: roomCodeParamSchema }) }),
  join
);
router.post(
  "/:gameId/move",
  validate({
    params: z.object({ gameId: roomCodeParamSchema }),
    body: z.object({ index: z.coerce.number().int().min(0).max(8) })
  }),
  move
);

export default router;
