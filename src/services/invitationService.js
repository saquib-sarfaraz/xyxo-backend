import crypto from "node:crypto";
import mongoose from "mongoose";
import GameInvitation from "../models/GameInvitation.js";
import User from "../models/User.js";
import { createGame, joinGame } from "./gameService.js";
import { createNotification } from "./notificationService.js";
import { getIO } from "../sockets/index.js";
import { HttpError } from "../utils/httpError.js";

const INVITE_TTL_MS = 120_000;

const compactUser = (u) => ({
  _id: String(u?._id || ""),
  username: u?.username || "",
  name: u?.name || "",
  avatar: u?.avatar || ""
});

const emitToUser = (userId, eventName, payload) => {
  const io = getIO();
  if (!io || !userId) return;
  const id = String(userId);
  io.to(`user:${id}`).emit(eventName, payload);
  io.to(id).emit(eventName, payload);
};

const expireStaleInvitations = async (filter = {}) => {
  const now = new Date();
  await GameInvitation.updateMany(
    { ...filter, status: "pending", expiresAt: { $lte: now } },
    { $set: { status: "expired" } }
  );
};

export const sendInvitation = async ({ senderId, recipientId, matchType = "private", roomCode = "" }) => {
  if (!mongoose.isValidObjectId(recipientId)) throw new HttpError(400, "Invalid recipient");
  if (String(senderId) === String(recipientId)) throw new HttpError(400, "Cannot invite yourself");

  const [sender, recipient] = await Promise.all([
    User.findById(senderId).select("username name avatar blockedUsers"),
    User.findById(recipientId).select("username name avatar blockedUsers")
  ]);
  if (!sender) throw new HttpError(401, "Unauthorized");
  if (!recipient) throw new HttpError(404, "User not found");

  const isBlocked =
    (sender.blockedUsers || []).some((id) => String(id) === String(recipientId)) ||
    (recipient.blockedUsers || []).some((id) => String(id) === String(senderId));
  if (isBlocked) throw new HttpError(403, "Cannot invite this user");

  await expireStaleInvitations({ sender: senderId, recipient: recipientId });

  const existing = await GameInvitation.findOne({
    sender: senderId,
    recipient: recipientId,
    status: "pending",
    expiresAt: { $gt: new Date() }
  }).lean();
  if (existing) throw new HttpError(409, "An active invitation is already pending");

  const invitationId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

  const invitation = await GameInvitation.create({
    invitationId,
    sender: senderId,
    recipient: recipientId,
    matchType,
    roomCode: String(roomCode || ""),
    status: "pending",
    expiresAt
  });

  await createNotification(String(recipientId), {
    type: "game_invite",
    message: `${sender.username} challenged you to a match`
  });

  const payload = {
    invitationId: invitation.invitationId,
    fromUser: compactUser(sender),
    toUser: compactUser(recipient),
    matchType: invitation.matchType,
    roomCode: invitation.roomCode || null,
    gameId: invitation.roomCode || null,
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    createdAt: invitation.createdAt
  };

  emitToUser(recipientId, "game:invite:received", payload);
  emitToUser(recipientId, "game:invite_received", payload);

  return payload;
};

export const acceptInvitation = async ({ invitationId, userId }) => {
  const query = mongoose.isValidObjectId(invitationId)
    ? { $or: [{ invitationId }, { _id: invitationId }] }
    : { invitationId: String(invitationId || "").trim() };

  const invitation = await GameInvitation.findOne(query);
  if (!invitation) throw new HttpError(404, "Invitation not found");
  if (String(invitation.recipient) !== String(userId)) throw new HttpError(403, "Forbidden");
  if (invitation.status !== "pending") {
    throw new HttpError(409, `Invitation is already ${invitation.status}`);
  }
  if (invitation.expiresAt <= new Date()) {
    invitation.status = "expired";
    await invitation.save();
    throw new HttpError(410, "Invitation has expired");
  }

  let roomCode = invitation.roomCode;
  let game;
  if (roomCode) {
    game = await joinGame(roomCode, String(userId));
  } else {
    const created = await createGame(String(invitation.sender));
    roomCode = created.roomCode || created.roomId || created.id;
    game = await joinGame(roomCode, String(userId));
  }

  invitation.status = "accepted";
  invitation.roomCode = String(roomCode);
  await invitation.save();

  const payload = {
    invitationId: invitation.invitationId,
    roomCode: String(roomCode),
    gameId: String(roomCode),
    matchType: invitation.matchType,
    status: "accepted",
    game
  };

  emitToUser(invitation.sender, "game:invite:accepted", payload);
  emitToUser(invitation.sender, "game:invite_accepted", payload);
  emitToUser(invitation.sender, "game:started", payload);

  emitToUser(invitation.recipient, "game:invite:accepted", payload);
  emitToUser(invitation.recipient, "game:invite_accepted", payload);
  emitToUser(invitation.recipient, "game:started", payload);

  return payload;
};

export const declineInvitation = async ({ invitationId, userId }) => {
  const query = mongoose.isValidObjectId(invitationId)
    ? { $or: [{ invitationId }, { _id: invitationId }] }
    : { invitationId: String(invitationId || "").trim() };

  const invitation = await GameInvitation.findOne(query);
  if (!invitation) throw new HttpError(404, "Invitation not found");
  if (String(invitation.recipient) !== String(userId)) throw new HttpError(403, "Forbidden");
  if (invitation.status !== "pending") return { ok: true, status: invitation.status };

  invitation.status = "declined";
  await invitation.save();

  const payload = {
    invitationId: invitation.invitationId,
    status: "declined",
    byUserId: String(userId)
  };
  emitToUser(invitation.sender, "game:invite:declined", payload);
  return payload;
};

export const cancelInvitation = async ({ invitationId, userId }) => {
  const query = mongoose.isValidObjectId(invitationId)
    ? { $or: [{ invitationId }, { _id: invitationId }] }
    : { invitationId: String(invitationId || "").trim() };

  const invitation = await GameInvitation.findOne(query);
  if (!invitation) throw new HttpError(404, "Invitation not found");
  if (String(invitation.sender) !== String(userId)) throw new HttpError(403, "Forbidden");
  if (invitation.status !== "pending") return { ok: true, status: invitation.status };

  invitation.status = "cancelled";
  await invitation.save();

  const payload = {
    invitationId: invitation.invitationId,
    status: "cancelled",
    byUserId: String(userId)
  };
  emitToUser(invitation.recipient, "game:invite:cancelled", payload);
  return payload;
};

export const listActiveInvitations = async (userId) => {
  await expireStaleInvitations({ $or: [{ recipient: userId }, { sender: userId }] });
  const now = new Date();

  const [incoming, outgoing] = await Promise.all([
    GameInvitation.find({ recipient: userId, status: "pending", expiresAt: { $gt: now } })
      .populate("sender", "username name avatar")
      .sort({ createdAt: -1 })
      .lean(),
    GameInvitation.find({ sender: userId, status: "pending", expiresAt: { $gt: now } })
      .populate("recipient", "username name avatar")
      .sort({ createdAt: -1 })
      .lean()
  ]);

  return {
    incoming: incoming.map((inv) => ({
      invitationId: inv.invitationId,
      fromUser: inv.sender ? compactUser(inv.sender) : null,
      matchType: inv.matchType,
      roomCode: inv.roomCode || null,
      status: inv.status,
      expiresAt: inv.expiresAt,
      createdAt: inv.createdAt
    })),
    outgoing: outgoing.map((inv) => ({
      invitationId: inv.invitationId,
      toUser: inv.recipient ? compactUser(inv.recipient) : null,
      matchType: inv.matchType,
      roomCode: inv.roomCode || null,
      status: inv.status,
      expiresAt: inv.expiresAt,
      createdAt: inv.createdAt
    }))
  };
};
