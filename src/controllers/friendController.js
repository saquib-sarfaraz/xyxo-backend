import mongoose from "mongoose";
import FriendRequest from "../models/FriendRequest.js";
import GameInvitation from "../models/GameInvitation.js";
import User from "../models/User.js";
import { createNotification } from "../services/notificationService.js";
import { getIO } from "../sockets/index.js";
import { isUserOnline } from "../sockets/presence.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { HttpError } from "../utils/httpError.js";

const compactFriend = (u) => ({
  _id: u._id,
  username: u.username,
  name: u.name,
  avatar: u.avatar,
  lastSeenAt: u.lastSeenAt || null,
  online: isUserOnline(u._id)
});

const emitUserEvent = (userId, eventName, payload) => {
  const io = getIO();
  if (!io || !userId) return;
  const id = String(userId);
  io.to(`user:${id}`).emit(eventName, payload);
  io.to(id).emit(eventName, payload);
};

export const sendRequest = asyncHandler(async (req, res) => {
  const senderId = req.user.id;
  const { receiverId } = req.body;

  if (!mongoose.isValidObjectId(receiverId)) throw new HttpError(400, "Invalid target user");
  if (senderId === receiverId) throw new HttpError(400, "Cannot friend yourself");

  const [sender, receiver] = await Promise.all([
    User.findById(senderId).select("username name avatar friends blockedUsers"),
    User.findById(receiverId).select("username name avatar friends blockedUsers settings")
  ]);

  if (!sender) throw new HttpError(401, "Unauthorized");
  if (!receiver) throw new HttpError(404, "Receiver not found");

  const isBlocked =
    (sender.blockedUsers || []).some((id) => id.toString() === receiverId) ||
    (receiver.blockedUsers || []).some((id) => id.toString() === senderId);
  if (isBlocked) throw new HttpError(403, "Cannot interact with this user");

  if (receiver.settings?.allowFriendRequests === false) {
    throw new HttpError(403, "User is not accepting friend requests");
  }

  const alreadyFriends =
    (receiver.friends || []).some((id) => id.toString() === senderId) ||
    (sender.friends || []).some((id) => id.toString() === receiverId);
  if (alreadyFriends) throw new HttpError(409, "Already friends");

  const existingPending = await FriendRequest.findOne({
    status: "pending",
    $or: [
      { sender: senderId, receiver: receiverId },
      { sender: receiverId, receiver: senderId }
    ]
  });
  if (existingPending) throw new HttpError(409, "Request already pending");

  let request;
  try {
    request = await FriendRequest.create({ sender: senderId, receiver: receiverId });
  } catch (err) {
    if (err?.code === 11000) throw new HttpError(409, "Request already pending");
    throw err;
  }

  await createNotification(receiverId, {
    type: "friend_request",
    message: `Friend request from ${sender.username}`
  });

  const eventPayload = {
    fromUser: compactFriend(sender),
    request: {
      _id: String(request._id),
      from: compactFriend(sender),
      sender: compactFriend(sender),
      status: "pending",
      createdAt: request.createdAt
    }
  };
  emitUserEvent(receiverId, "friend:request:received", eventPayload);
  emitUserEvent(receiverId, "friend:request_received", eventPayload);

  res.status(201).json({ request });
});

export const acceptRequest = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { requestId } = req.params;
  if (!mongoose.isValidObjectId(requestId)) throw new HttpError(400, "Invalid request id");

  const request = await FriendRequest.findById(requestId);
  if (!request || request.status !== "pending") throw new HttpError(404, "Request not found");
  if (request.receiver.toString() !== userId) throw new HttpError(403, "Forbidden");

  const [sender, receiver] = await Promise.all([
    User.findById(request.sender).select("username name avatar lastSeenAt"),
    User.findById(request.receiver).select("username name avatar lastSeenAt")
  ]);
  if (!sender || !receiver) throw new HttpError(404, "User not found");

  await Promise.all([
    User.updateOne({ _id: sender._id }, { $addToSet: { friends: receiver._id } }),
    User.updateOne({ _id: receiver._id }, { $addToSet: { friends: sender._id } }),
    FriendRequest.deleteOne({ _id: request._id })
  ]);

  await createNotification(sender._id.toString(), {
    type: "friend_accepted",
    message: `${receiver.username} accepted your friend request`
  });

  const senderPayload = {
    friend: compactFriend(receiver),
    acceptedBy: compactFriend(receiver),
    requestId: String(request._id)
  };
  const receiverPayload = {
    friend: compactFriend(sender),
    acceptedBy: compactFriend(receiver),
    requestId: String(request._id)
  };
  emitUserEvent(sender._id, "friend:added", senderPayload);
  emitUserEvent(sender._id, "friend:accepted", senderPayload);
  emitUserEvent(receiver._id, "friend:added", receiverPayload);
  emitUserEvent(receiver._id, "friend:accepted", receiverPayload);

  res.json({ ok: true, friend: compactFriend(sender) });
});

export const rejectRequest = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { requestId } = req.params;
  if (!mongoose.isValidObjectId(requestId)) throw new HttpError(400, "Invalid request id");

  const request = await FriendRequest.findById(requestId);
  if (!request || request.status !== "pending") throw new HttpError(404, "Request not found");
  if (request.receiver.toString() !== userId) throw new HttpError(403, "Forbidden");

  await FriendRequest.deleteOne({ _id: request._id });
  emitUserEvent(request.sender, "friend:request:rejected", {
    requestId: String(request._id),
    byUserId: userId
  });

  res.json({ ok: true });
});

export const cancelRequest = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { requestId } = req.params;
  if (!mongoose.isValidObjectId(requestId)) throw new HttpError(400, "Invalid request id");

  const request = await FriendRequest.findById(requestId);
  if (!request || request.status !== "pending") throw new HttpError(404, "Request not found");
  if (request.sender.toString() !== userId) throw new HttpError(403, "Forbidden");

  await FriendRequest.deleteOne({ _id: request._id });
  emitUserEvent(request.receiver, "friend:request:cancelled", {
    requestId: String(request._id),
    byUserId: userId
  });

  res.json({ ok: true });
});

export const removeFriend = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { friendId } = req.params;
  if (!mongoose.isValidObjectId(friendId)) throw new HttpError(400, "Invalid friend id");

  await Promise.all([
    User.updateOne({ _id: userId }, { $pull: { friends: friendId } }),
    User.updateOne({ _id: friendId }, { $pull: { friends: userId } })
  ]);

  emitUserEvent(userId, "friend:removed", { friendId: String(friendId) });
  emitUserEvent(friendId, "friend:removed", { friendId: String(userId) });

  res.json({ ok: true });
});

export const blockUser = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { targetUserId } = req.params;
  if (!mongoose.isValidObjectId(targetUserId)) throw new HttpError(400, "Invalid user id");
  if (userId === targetUserId) throw new HttpError(400, "Cannot block yourself");

  const target = await User.findById(targetUserId).select("_id");
  if (!target) throw new HttpError(404, "User not found");

  await Promise.all([
    User.updateOne(
      { _id: userId },
      { $addToSet: { blockedUsers: target._id }, $pull: { friends: target._id } }
    ),
    User.updateOne({ _id: target._id }, { $pull: { friends: userId } }),
    FriendRequest.deleteMany({
      $or: [
        { sender: userId, receiver: target._id },
        { sender: target._id, receiver: userId }
      ]
    }),
    GameInvitation.updateMany(
      {
        status: "pending",
        $or: [
          { sender: userId, recipient: target._id },
          { sender: target._id, recipient: userId }
        ]
      },
      { $set: { status: "cancelled" } }
    )
  ]);

  emitUserEvent(userId, "friend:removed", { friendId: String(target._id) });
  emitUserEvent(target._id, "friend:removed", { friendId: String(userId) });

  res.json({ ok: true });
});

export const unblockUser = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { targetUserId } = req.params;
  if (!mongoose.isValidObjectId(targetUserId)) throw new HttpError(400, "Invalid user id");

  await User.updateOne({ _id: userId }, { $pull: { blockedUsers: targetUserId } });
  res.json({ ok: true });
});

export const listFriends = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id)
    .populate("friends", "username name avatar lastSeenAt")
    .lean();
  if (!user) throw new HttpError(404, "User not found");

  const friends = (user.friends || []).map(compactFriend);
  res.json({ friends });
});

export const listIncomingRequests = asyncHandler(async (req, res) => {
  const [incoming, outgoing] = await Promise.all([
    FriendRequest.find({ receiver: req.user.id, status: "pending" })
      .populate("sender", "username name avatar lastSeenAt")
      .sort({ createdAt: -1 })
      .lean(),
    FriendRequest.find({ sender: req.user.id, status: "pending" })
      .populate("receiver", "username name avatar lastSeenAt")
      .sort({ createdAt: -1 })
      .lean()
  ]);

  res.json({
    incoming: incoming.map((r) => ({
      ...r,
      sender: r.sender ? compactFriend(r.sender) : null
    })),
    outgoing: outgoing.map((r) => ({
      ...r,
      receiver: r.receiver ? compactFriend(r.receiver) : null
    })),
    requests: incoming.map((r) => ({
      ...r,
      sender: r.sender ? compactFriend(r.sender) : null
    }))
  });
});
