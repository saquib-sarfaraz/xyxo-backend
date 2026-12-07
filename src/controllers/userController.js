import mongoose from "mongoose";
import FriendRequest from "../models/FriendRequest.js";
import Match from "../models/Match.js";
import User from "../models/User.js";
import { isUserOnline } from "../sockets/presence.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { HttpError } from "../utils/httpError.js";

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const calcWinRate = (wins, losses, draws) => {
  const total = wins + losses + draws;
  return total > 0 ? Math.round((wins / total) * 100) : 0;
};

export const getUserStats = asyncHandler(async (req, res) => {
  const userId = String(req.params?.id || "");
  if (!mongoose.isValidObjectId(userId)) throw new HttpError(400, "Invalid user id");

  const user = await User.findById(userId)
    .select("name username avatar region stats")
    .lean();
  if (!user) throw new HttpError(404, "User not found");

  const wins = Number(user?.stats?.wins || 0);
  const losses = Number(user?.stats?.losses || 0);
  const draws = Number(user?.stats?.draws || 0);
  const totalGames = wins + losses + draws;
  const winRate = calcWinRate(wins, losses, draws);

  const recentMatches = await Match.find({ players: userId })
    .sort({ createdAt: -1 })
    .limit(10)
    .populate("players", "username name avatar")
    .populate("winner", "username")
    .populate("loser", "username")
    .lean();

  const enrichedMatches = recentMatches.map((m) => {
    const isDraw = Boolean(m.isDraw);
    const playerIds = (m.players || []).map((p) => String(p._id));
    const userIndex = playerIds.indexOf(userId);
    let result = "loss";
    if (isDraw) result = "draw";
    else if (m.winner && String(m.winner._id) === userId) result = "win";
    else if (m.loser && String(m.loser._id) === userId) result = "loss";

    return {
      _id: m._id,
      date: m.createdAt,
      result,
      isDraw,
      opponent: userIndex >= 0 ? m.players[userIndex === 0 ? 1 : 0] : null
    };
  });

  const stats = {
    wins,
    losses,
    draws,
    totalGames,
    xp: Number(user?.stats?.xp || 0),
    winRate,
    currentStreak: Number(user?.stats?.currentStreak || 0),
    bestStreak: Number(user?.stats?.bestStreak || 0)
  };

  res.json({
    user: {
      _id: user._id,
      name: user.name,
      username: user.username,
      avatar: user.avatar,
      region: user.region,
      stats,
      recentMatches: enrichedMatches
    }
  });
});

export const me = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).populate("friends", "username name avatar");
  if (!user) throw new HttpError(404, "User not found");
  res.json({ user });
});

export const updateMe = asyncHandler(async (req, res) => {
  const updates = {};

  if (typeof req.body.name === "string") updates.name = req.body.name;
  if (typeof req.body.avatar === "string") updates.avatar = req.body.avatar;

  if (req.body.settings && typeof req.body.settings === "object") {
    for (const [key, value] of Object.entries(req.body.settings)) {
      updates[`settings.${key}`] = value;
    }
  }

  const user = await User.findByIdAndUpdate(req.user.id, { $set: updates }, { new: true });
  if (!user) throw new HttpError(404, "User not found");
  res.json({ user });
});

const buildRelationshipMaps = async (myId) => {
  const [meDoc, blockedByOthers, pendingReqs] = await Promise.all([
    User.findById(myId).select("friends blockedUsers").lean(),
    User.find({ blockedUsers: myId }).select("_id").lean(),
    FriendRequest.find({
      status: "pending",
      $or: [{ sender: myId }, { receiver: myId }]
    }).lean()
  ]);

  const friendIds = new Set((meDoc?.friends || []).map((id) => String(id)));
  const blockedIds = new Set([
    ...(meDoc?.blockedUsers || []).map((id) => String(id)),
    ...blockedByOthers.map((u) => String(u._id))
  ]);

  const outgoingByReceiver = new Map();
  const incomingBySender = new Map();
  for (const r of pendingReqs) {
    const s = String(r.sender);
    const rec = String(r.receiver);
    if (s === String(myId)) outgoingByReceiver.set(rec, String(r._id));
    else if (rec === String(myId)) incomingBySender.set(s, String(r._id));
  }

  return { friendIds, blockedIds, outgoingByReceiver, incomingBySender };
};

const enrichPublicUser = (u, { friendIds, outgoingByReceiver, incomingBySender }) => {
  const id = String(u._id);
  const outgoingReqId = outgoingByReceiver.get(id) || null;
  const incomingReqId = incomingBySender.get(id) || null;
  return {
    _id: u._id,
    username: u.username,
    name: u.name,
    avatar: u.avatar,
    stats: u.stats ? { xp: Number(u.stats.xp || 0), wins: Number(u.stats.wins || 0) } : undefined,
    online: isUserOnline(id),
    lastSeenAt: u.lastSeenAt || null,
    isFriend: friendIds.has(id),
    isPendingOutgoing: Boolean(outgoingReqId),
    isPendingIncoming: Boolean(incomingReqId),
    requestId: outgoingReqId || incomingReqId || null
  };
};

export const search = asyncHandler(async (req, res) => {
  const q = String(req.query?.q || "").trim();
  const page = Math.max(1, Number(req.query?.page || 1));
  const limit = Math.min(25, Math.max(1, Number(req.query?.limit || 15)));
  const skip = (page - 1) * limit;
  const safeQ = q ? escapeRegex(q) : "";

  const rel = await buildRelationshipMaps(req.user.id);
  const excludedIds = [
    new mongoose.Types.ObjectId(req.user.id),
    ...Array.from(rel.friendIds).filter(mongoose.isValidObjectId).map((id) => new mongoose.Types.ObjectId(id)),
    ...Array.from(rel.blockedIds).filter(mongoose.isValidObjectId).map((id) => new mongoose.Types.ObjectId(id))
  ];

  const query = {
    _id: { $nin: excludedIds }
  };
  if (safeQ) {
    const orClauses = [
      { username: { $regex: safeQ, $options: "i" } },
      { name: { $regex: safeQ, $options: "i" } }
    ];
    if (mongoose.isValidObjectId(q)) {
      orClauses.push({ _id: new mongoose.Types.ObjectId(q) });
    }
    query.$or = orClauses;
  }

  const users = await User.find(query)
    .select("username name avatar lastSeenAt stats.xp stats.wins")
    .sort({ username: 1 })
    .skip(skip)
    .limit(limit + 1)
    .lean();

  const hasMore = users.length > limit;
  const slice = hasMore ? users.slice(0, limit) : users;
  const enriched = slice.map((u) => enrichPublicUser(u, rel));

  res.json({ users: enriched, page, hasMore });
});

export const suggested = asyncHandler(async (req, res) => {
  const limit = Math.min(20, Math.max(1, Number(req.query?.limit || 10)));
  const rel = await buildRelationshipMaps(req.user.id);

  const excludedIds = [
    new mongoose.Types.ObjectId(req.user.id),
    ...Array.from(rel.friendIds).filter(mongoose.isValidObjectId).map((id) => new mongoose.Types.ObjectId(id)),
    ...Array.from(rel.blockedIds).filter(mongoose.isValidObjectId).map((id) => new mongoose.Types.ObjectId(id))
  ];

  const candidates = await User.find({ _id: { $nin: excludedIds } })
    .select("username name avatar lastSeenAt stats.xp stats.wins")
    .sort({ lastSeenAt: -1, "stats.xp": -1 })
    .limit(limit * 2)
    .lean();

  const enriched = candidates
    .map((u) => enrichPublicUser(u, rel))
    .sort((a, b) => Number(b.online) - Number(a.online))
    .slice(0, limit);

  res.json({ users: enriched });
});
