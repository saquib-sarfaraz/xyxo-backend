import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  acceptRequest,
  blockUser,
  cancelRequest,
  listFriends,
  listIncomingRequests,
  rejectRequest,
  removeFriend,
  sendRequest,
  unblockUser
} from "../controllers/friendController.js";
import { requireAuth } from "../middleware/authMiddleware.js";
import { validate } from "../middleware/validateMiddleware.js";

const router = Router();

const friendActionLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false
});

router.use(requireAuth);

router.get("/", listFriends);
router.get("/requests", listIncomingRequests);
router.get("/requests/pending", listIncomingRequests);

router.post(
  "/requests",
  friendActionLimiter,
  validate({
    body: z.object({
      receiverId: z.string().min(1)
    })
  }),
  sendRequest
);

router.post(
  "/requests/:requestId/accept",
  friendActionLimiter,
  validate({
    params: z.object({ requestId: z.string().min(1) })
  }),
  acceptRequest
);

router.post(
  "/requests/:requestId/reject",
  friendActionLimiter,
  validate({
    params: z.object({ requestId: z.string().min(1) })
  }),
  rejectRequest
);

router.delete(
  "/requests/:requestId",
  friendActionLimiter,
  validate({
    params: z.object({ requestId: z.string().min(1) })
  }),
  cancelRequest
);

router.delete(
  "/:friendId",
  friendActionLimiter,
  validate({
    params: z.object({ friendId: z.string().min(1) })
  }),
  removeFriend
);

router.post(
  "/block/:targetUserId",
  friendActionLimiter,
  validate({
    params: z.object({ targetUserId: z.string().min(1) })
  }),
  blockUser
);

router.delete(
  "/block/:targetUserId",
  friendActionLimiter,
  validate({
    params: z.object({ targetUserId: z.string().min(1) })
  }),
  unblockUser
);

export default router;
