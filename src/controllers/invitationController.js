import { asyncHandler } from "../utils/asyncHandler.js";
import {
  acceptInvitation,
  cancelInvitation,
  declineInvitation,
  listActiveInvitations,
  sendInvitation
} from "../services/invitationService.js";

export const list = asyncHandler(async (req, res) => {
  const data = await listActiveInvitations(req.user.id);
  res.json(data);
});

export const create = asyncHandler(async (req, res) => {
  const invitation = await sendInvitation({
    senderId: req.user.id,
    recipientId: req.body.recipientId,
    matchType: req.body.matchType || "private",
    roomCode: req.body.roomCode || ""
  });
  res.status(201).json({ invitation });
});

export const accept = asyncHandler(async (req, res) => {
  const result = await acceptInvitation({
    invitationId: req.params.invitationId,
    userId: req.user.id
  });
  res.json(result);
});

export const decline = asyncHandler(async (req, res) => {
  const result = await declineInvitation({
    invitationId: req.params.invitationId,
    userId: req.user.id
  });
  res.json(result);
});

export const cancel = asyncHandler(async (req, res) => {
  const result = await cancelInvitation({
    invitationId: req.params.invitationId,
    userId: req.user.id
  });
  res.json(result);
});
