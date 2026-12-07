import crypto from "node:crypto";
import mongoose from "mongoose";
import Game from "../models/Game.js";
import Match from "../models/Match.js";
import User from "../models/User.js";
import { computeWinner } from "../utils/ticTacToe.js";
import { HttpError } from "../utils/httpError.js";

const ROOM_CODE_REGEX = /^[0-9]{10}$/;
const MAX_ROOM_CODE_ATTEMPTS = 8;

const generateRoomCode = () => String(crypto.randomInt(1_000_000_000, 10_000_000_000));

const resolveGameQuery = (identifier) => {
  const id = String(identifier || "").trim();
  if (!id) throw new HttpError(400, "Invalid room code");
  if (ROOM_CODE_REGEX.test(id)) return { roomCode: id };
  if (mongoose.isValidObjectId(id)) return { _id: id };
  throw new HttpError(400, "Invalid room code");
};

const roomCache = new Map(); // roomKey -> populated lean game

const getRoomKey = (game) => String(game?.roomCode || game?.roomId || game?._id || "");

const sanitizeGameForClient = (game) => {
  if (!game || typeof game !== "object") return null;
  const publicId = game.roomCode || String(game._id || game.roomId || game.id || "");
  const { _id, isProcessing, ...rest } = game;
  return {
    ...rest,
    id: publicId,
    roomId: publicId,
    roomCode: game.roomCode || null
  };
};

const cacheGame = (game) => {
  if (!game || typeof game !== "object") return;
  if (game.roomCode) roomCache.set(String(game.roomCode), game);
  if (game._id) roomCache.set(String(game._id), game);
};

const invalidateCache = (identifier, game = null) => {
  if (identifier) roomCache.delete(String(identifier).trim());
  if (game?.roomCode) roomCache.delete(String(game.roomCode));
  if (game?._id) roomCache.delete(String(game._id));
};

const populateGame = (q) => q.populate("players", "username name avatar");
const fetchGameByQuery = async (query) => {
  const doc = await populateGame(Game.findOne(query)).lean();
  if (doc) cacheGame(doc);
  return doc;
};
const fetchGame = async (gameId) => await fetchGameByQuery({ _id: gameId });
const randomTurn = () => (Math.random() > 0.5 ? "X" : "O");

export const createGame = async (userId) => {
  for (let attempt = 0; attempt < MAX_ROOM_CODE_ATTEMPTS; attempt += 1) {
    const roomCode = generateRoomCode();
    try {
      const game = await Game.create({
        roomCode,
        players: [userId],
        status: "waiting",
        turn: "X",
        turnStartedAt: new Date()
      });
      const populated = await fetchGame(game._id);
      return sanitizeGameForClient(populated);
    } catch (err) {
      if (err?.code === 11000) continue;
      throw err;
    }
  }
  throw new HttpError(503, "Unable to generate a unique room code, please try again");
};

export const joinGame = async (gameId, userId) => {
  const query = resolveGameQuery(gameId);

  const existing = await Game.findOne(query);
  if (!existing) throw new HttpError(404, "Game not found");

  const isAlreadyPlayer = (existing.players || []).some((p) => p.toString() === userId);
  if (isAlreadyPlayer) return sanitizeGameForClient(await fetchGame(existing._id));

  const creatorId = existing.players?.[0]?.toString();
  if (!creatorId) throw new HttpError(409, "Game is invalid");

  // Randomize X/O assignment by choosing the order of the players array.
  const players = Math.random() > 0.5 ? [creatorId, userId] : [userId, creatorId];
  const startingTurn = randomTurn();
  const now = new Date();

  const updated = await Game.findOneAndUpdate(
    {
      _id: existing._id,
      status: "waiting",
      "players.0": existing.players[0],
      "players.1": { $exists: false },
      players: { $ne: userId }
    },
    {
      $set: {
        players,
        status: "playing",
        turn: startingTurn,
        turnStartedAt: now,
        board: Array(9).fill(""),
        winner: "",
        rematchVotes: [],
        moveSeq: 0,
        lastMoveId: ""
      }
    },
    { new: true }
  );

  if (updated) {
    invalidateCache(gameId, updated);
    return sanitizeGameForClient(await fetchGame(updated._id));
  }

  const latest = await Game.findById(existing._id);
  if (!latest) throw new HttpError(404, "Game not found");

  const isPlayerNow = (latest.players || []).some((p) => p.toString() === userId);
  if (isPlayerNow) return sanitizeGameForClient(await fetchGame(latest._id));

  if ((latest.players || []).length >= 2) throw new HttpError(409, "Game full");
  if (latest.status !== "waiting") throw new HttpError(409, "Game is not joinable");

  throw new HttpError(409, "Unable to join game");
};

export const getGame = async (gameId, userId) => {
  const query = resolveGameQuery(gameId);
  const game = await fetchGameByQuery(query);
  if (!game) throw new HttpError(404, "Game not found");
  const isPlayer = (game.players || []).some((p) => String(p?._id || p) === userId);
  if (!isPlayer) throw new HttpError(403, "Forbidden");
  return sanitizeGameForClient(game);
};

export const listMyGames = async (userId) => {
  const games = await populateGame(
    Game.find({ players: userId }).sort({ updatedAt: -1 }).limit(50)
  ).lean();
  return games.map(sanitizeGameForClient);
};

const userMark = (game, userId) => {
  const p0 = game.players?.[0]?._id ?? game.players?.[0];
  const p1 = game.players?.[1]?._id ?? game.players?.[1];
  if (p0?.toString() === userId) return "X";
  if (p1?.toString() === userId) return "O";
  return null;
};

const XP_WIN = 50;
const XP_LOSS = 10;
const XP_DRAW = 25;

const DEBUG = false;
const log = (...args) => DEBUG && console.log("[GAME]", ...args);

const updateFinishedMatchStats = async (game, winnerMark) => {
  if (!Array.isArray(game.players) || game.players.length < 2) return;

  const xPlayerId = String(game.players[0]?._id ?? game.players[0] ?? "");
  const oPlayerId = String(game.players[1]?._id ?? game.players[1] ?? "");
  if (!xPlayerId || !oPlayerId || xPlayerId === oPlayerId) return;

  const updateStreak = async (userId, isWin) => {
    const user = await User.findById(userId).select("stats").lean();
    if (!user) return;

    const currentStreak = isWin ? Number(user?.stats?.currentStreak || 0) + 1 : 0;
    const bestStreak = Math.max(currentStreak, Number(user?.stats?.bestStreak || 0));

    await User.updateOne(
      { _id: userId },
      {
        $set: {
          "stats.currentStreak": currentStreak,
          "stats.bestStreak": bestStreak
        }
      }
    );
  };

  if (winnerMark === "DRAW") {
    await Promise.all([
      User.updateOne(
        { _id: xPlayerId },
        {
          $inc: {
            "stats.draws": 1,
            "stats.xp": XP_DRAW
          },
          $set: {
            "stats.currentStreak": 0
          }
        }
      ),
      User.updateOne(
        { _id: oPlayerId },
        {
          $inc: {
            "stats.draws": 1,
            "stats.xp": XP_DRAW
          },
          $set: {
            "stats.currentStreak": 0
          }
        }
      )
    ]);
    return;
  }

  if (winnerMark !== "X" && winnerMark !== "O") return;

  const winnerId = winnerMark === "X" ? xPlayerId : oPlayerId;
  const loserId = winnerMark === "X" ? oPlayerId : xPlayerId;

  await Promise.all([
    User.updateOne(
      { _id: winnerId },
      {
        $inc: {
          "stats.wins": 1,
          "stats.xp": XP_WIN
        }
      }
    ),
    User.updateOne(
      { _id: loserId },
      {
        $inc: {
          "stats.losses": 1,
          "stats.xp": XP_LOSS
        },
        $set: {
          "stats.currentStreak": 0
        }
      }
    )
  ]);

  await updateStreak(winnerId, true);
  await updateStreak(loserId, false);
};

const recordMatchResult = async (game, winnerMark) => {
  if (!game?._id) return;
  if (!Array.isArray(game.players) || game.players.length < 2) return;

  const xPlayerId = game.players[0]?._id ?? game.players[0];
  const oPlayerId = game.players[1]?._id ?? game.players[1];
  if (!xPlayerId || !oPlayerId || xPlayerId.toString() === oPlayerId.toString()) return;

  if (winnerMark === "DRAW") {
    await Match.create({
      game: game._id,
      players: [xPlayerId, oPlayerId],
      isDraw: true
    });
    return;
  }

  if (winnerMark !== "X" && winnerMark !== "O") return;

  const winnerId = winnerMark === "X" ? xPlayerId : oPlayerId;
  const loserId = winnerMark === "X" ? oPlayerId : xPlayerId;

  await Match.create({
    game: game._id,
    players: [xPlayerId, oPlayerId],
    winner: winnerId,
    loser: loserId,
    isDraw: false,
    xpAwarded: XP_WIN
  });
};

export const processMove = async (
  gameId,
  userId,
  index,
  powerUp = null,
  powerUpTarget = null,
  moveId = null,
  expectedRoundId = null
) => {
  const tStart = performance.now();
  const query = resolveGameQuery(gameId);
  const isPowerUpOnly = Boolean(powerUp);
  if (!isPowerUpOnly && (!Number.isInteger(index) || index < 0 || index > 8)) {
    throw new HttpError(400, "Invalid move index");
  }

  const cacheKey = String(gameId).trim();
  let game = roomCache.get(cacheKey);
  if (!game) {
    game = await fetchGameByQuery(query);
  }
  if (!game) throw new HttpError(404, "Game not found");

  const currentRoundId = Number(game.roundId || 1);
  if (expectedRoundId != null && Number(expectedRoundId) !== currentRoundId) {
    throw new HttpError(409, "Stale move from previous round");
  }

  if (moveId && game.lastMoveId && String(game.lastMoveId) === String(moveId)) {
    return {
      game: sanitizeGameForClient(game),
      duplicate: true,
      serverMs: +(performance.now() - tStart).toFixed(2)
    };
  }

  if (game.status !== "playing") {
    throw new HttpError(409, "Game is not active");
  }
  if (!Array.isArray(game.players) || game.players.length < 2) {
    throw new HttpError(409, "Waiting for opponent");
  }
  if (game.winner) {
    throw new HttpError(409, "Game already has a winner");
  }

  const mark = userMark(game, userId);
  if (!mark) {
    throw new HttpError(403, "Forbidden");
  }
  if (game.turn !== mark) {
    throw new HttpError(409, "Not your turn");
  }
  if (!isPowerUpOnly && game.board?.[index]) {
    throw new HttpError(409, "Cell already taken");
  }

  const nextBoard = Array.isArray(game.board) ? game.board.slice() : Array(9).fill("");
  if (!isPowerUpOnly) {
    nextBoard[index] = mark;
  }

  const frozenMark = game.frozenPlayer || "";
  const isFrozen = frozenMark === mark;
  let nextTurn = mark === "X" ? "O" : "X";
  let nextFrozen = "";

  if (!isPowerUpOnly) {
    if (frozenMark && nextTurn === frozenMark) {
      nextTurn = mark;
      nextFrozen = "";
    } else if (isFrozen) {
      nextFrozen = nextTurn;
      nextTurn = mark;
    }
  } else {
    nextTurn = game.turn;
    nextFrozen = frozenMark;
  }

  const currentPowerUps = game.powerUps || {
    X: { freeze: 1, remove: 1 },
    O: { freeze: 1, remove: 1 }
  };
  let nextPowerUps = currentPowerUps;
  let nextPowerUpUsed = "";
  let nextPowerUpTarget = null;

  if (powerUp === "freeze") {
    const playerPowerUps = currentPowerUps[mark] || { freeze: 1, remove: 1 };
    if (playerPowerUps.freeze <= 0) {
      throw new HttpError(400, "No freeze power-up remaining");
    }
    nextPowerUps = {
      ...currentPowerUps,
      [mark]: { ...playerPowerUps, freeze: playerPowerUps.freeze - 1 }
    };
    nextPowerUpUsed = "freeze";
    nextFrozen = mark === "X" ? "O" : "X";
  } else if (powerUp === "remove" && powerUpTarget !== null) {
    if (!Number.isInteger(powerUpTarget) || powerUpTarget < 0 || powerUpTarget > 8) {
      throw new HttpError(400, "Invalid power-up target");
    }
    const opponentMark = mark === "X" ? "O" : "X";
    if (nextBoard[powerUpTarget] !== opponentMark) {
      throw new HttpError(400, "Can only remove opponent's mark");
    }
    const playerPowerUps = currentPowerUps[mark] || { freeze: 1, remove: 1 };
    if (playerPowerUps.remove <= 0) {
      throw new HttpError(400, "No remove power-up remaining");
    }
    nextPowerUps = {
      ...currentPowerUps,
      [mark]: { ...playerPowerUps, remove: playerPowerUps.remove - 1 }
    };
    nextPowerUpUsed = "remove";
    nextPowerUpTarget = powerUpTarget;
    nextBoard[powerUpTarget] = "";
  }

  const winner = computeWinner(nextBoard);
  const now = new Date();
  const expectedSeq = Number(game.moveSeq || 0);

  const setFields = {
    board: nextBoard,
    turnStartedAt: now,
    powerUpUsed: nextPowerUpUsed,
    powerUpTarget: nextPowerUpTarget,
    powerUps: nextPowerUps,
    lastMoveId: moveId ? String(moveId) : ""
  };

  if (winner) {
    setFields.status = "finished";
    setFields.winner = winner;
    setFields.result = winner === "DRAW" ? "draw" : winner;
    setFields.finishedAt = now;
  } else {
    setFields.turn = nextTurn;
    setFields.frozenPlayer = nextFrozen;
  }

  const filter = {
    _id: game._id,
    status: "playing",
    turn: mark,
    roundId: currentRoundId,
    moveSeq: expectedSeq,
    ...(!isPowerUpOnly ? { [`board.${index}`]: "" } : {})
  };

  const updated = await Game.findOneAndUpdate(
    filter,
    {
      $set: setFields,
      $inc: { moveSeq: 1 }
    },
    { new: true, lean: true }
  );

  if (!updated) {
    invalidateCache(cacheKey, game);
    const fresh = await fetchGameByQuery(query);
    if (fresh && moveId && fresh.lastMoveId === String(moveId)) {
      return {
        game: sanitizeGameForClient(fresh),
        duplicate: true,
        serverMs: +(performance.now() - tStart).toFixed(2)
      };
    }
    throw new HttpError(409, "Move rejected: game state changed");
  }

  const populatedUpdated = {
    ...updated,
    players: game.players
  };
  cacheGame(populatedUpdated);

  if (winner) {
    setImmediate(() => {
      Promise.all([
        updateFinishedMatchStats(populatedUpdated, winner),
        recordMatchResult(populatedUpdated, winner)
      ]).catch((err) => {
        console.error("Failed to record match result.", err);
      });
    });
  }

  return {
    game: sanitizeGameForClient(populatedUpdated),
    duplicate: false,
    serverMs: +(performance.now() - tStart).toFixed(2)
  };
};

export const makeMove = async (gameId, userId, index, powerUp = null, powerUpTarget = null, moveId = null) => {
  const { game } = await processMove(gameId, userId, index, powerUp, powerUpTarget, moveId);
  return game;
};

export const leaveGame = async (gameId, userId) => {
  const query = resolveGameQuery(gameId);

  const game = await Game.findOne(query);
  if (!game) return null;

  const isPlayer = (game.players || []).some((p) => p.toString() === userId);
  if (!isPlayer) return sanitizeGameForClient(await fetchGame(game._id));

  const remaining = (game.players || []).filter((p) => p.toString() !== userId);
  if (remaining.length === 0) {
    invalidateCache(gameId, game);
    await Game.deleteOne({ _id: game._id });
    return null;
  }

  game.players = remaining;
  game.status = "waiting";
  game.winner = "";
  game.board = Array(9).fill("");
  game.turn = "X";
  game.turnStartedAt = new Date();
  game.rematchVotes = [];
  game.isProcessing = false;
  game.moveSeq = 0;
  game.lastMoveId = "";
  game.frozenPlayer = "";
  game.powerUpUsed = "";
  game.powerUpTarget = null;

  await game.save();
  invalidateCache(gameId, game);
  return sanitizeGameForClient(await fetchGame(game._id));
};

export const voteRematch = async (gameId, userId) => {
  const query = resolveGameQuery(gameId);

  const game = await Game.findOne(query);
  if (!game) throw new HttpError(404, "Game not found");

  const isPlayer = (game.players || []).some((p) => p.toString() === userId);
  if (!isPlayer) throw new HttpError(403, "Forbidden");

  if (!Array.isArray(game.players) || game.players.length < 2) throw new HttpError(409, "Waiting for opponent");
  if (game.status !== "finished") throw new HttpError(409, "Game is not finished");

  const afterVote = await Game.findOneAndUpdate(
    { _id: game._id, players: userId },
    { $addToSet: { rematchVotes: userId } },
    { new: true }
  );
  if (!afterVote) throw new HttpError(404, "Game not found");

  let reset = false;
  if ((afterVote.rematchVotes || []).length >= 2) {
    const now = new Date();
    const turn = randomTurn();
    const resetDoc = await Game.findOneAndUpdate(
      { _id: afterVote._id, status: "finished", "rematchVotes.1": { $exists: true } },
      {
        $set: {
          board: Array(9).fill(""),
          status: "playing",
          winner: "",
          result: "",
          finishedAt: null,
          turn,
          turnStartedAt: now,
          rematchVotes: [],
          isProcessing: false,
          frozenPlayer: "",
          powerUpUsed: "",
          powerUpTarget: null,
          powerUps: { X: { freeze: 1, remove: 1 }, O: { freeze: 1, remove: 1 } },
          moveSeq: 0,
          lastMoveId: ""
        },
        $inc: { roundId: 1 }
      },
      { new: true }
    );

    if (resetDoc) reset = true;
  }

  invalidateCache(gameId, game);
  const updated = sanitizeGameForClient(await fetchGame(game._id));
  const didReset = reset || updated?.status === "playing";
  return { game: updated, reset: didReset };
};

export const restartMatch = async (gameId, userId, expectedRoundId = null) => {
  const query = resolveGameQuery(gameId);
  const existing = await populateGame(Game.findOne(query)).lean();
  if (!existing) throw new HttpError(404, "Game not found");

  const isPlayer = (existing.players || []).some(
    (p) => String(p?._id ?? p) === String(userId)
  );
  if (!isPlayer) throw new HttpError(403, "Forbidden");
  if ((existing.players || []).length < 2) {
    throw new HttpError(409, "Waiting for opponent");
  }

  const currentRoundId = Number(existing.roundId || 1);
  if (expectedRoundId != null && Number(expectedRoundId) !== currentRoundId) {
    return sanitizeGameForClient(existing);
  }

  const now = new Date();
  const turn = randomTurn();

  const updated = await Game.findOneAndUpdate(
    {
      _id: existing._id,
      roundId: currentRoundId,
      "players.1": { $exists: true }
    },
    {
      $set: {
        board: Array(9).fill(""),
        status: "playing",
        winner: "",
        result: "",
        finishedAt: null,
        turn,
        turnStartedAt: now,
        rematchVotes: [],
        isProcessing: false,
        frozenPlayer: "",
        powerUpUsed: "",
        powerUpTarget: null,
        powerUps: { X: { freeze: 1, remove: 1 }, O: { freeze: 1, remove: 1 } },
        moveSeq: 0,
        lastMoveId: ""
      },
      $inc: { roundId: 1 }
    },
    { new: true, lean: true }
  );

  if (!updated) {
    invalidateCache(gameId, existing);
    const fresh = await fetchGame(existing._id);
    return sanitizeGameForClient(fresh);
  }

  const populatedUpdated = {
    ...updated,
    players: existing.players
  };
  cacheGame(populatedUpdated);
  return sanitizeGameForClient(populatedUpdated);
};

export const autoMove = async (gameId) => {
  const query = resolveGameQuery(gameId);

  const game = await Game.findOne(query);
  if (!game) throw new HttpError(404, "Game not found");

  if (game.status !== "playing") return null;
  if (!Array.isArray(game.players) || game.players.length < 2) return null;
  if (game.winner) return null;

  const emptyIndexes = [];
  for (let i = 0; i < game.board.length; i += 1) {
    if (!game.board[i]) emptyIndexes.push(i);
  }
  if (!emptyIndexes.length) return null;

  const index = emptyIndexes[Math.floor(Math.random() * emptyIndexes.length)];
  const symbol = game.turn;
  const userIdForSymbol =
    symbol === "X" ? game.players[0].toString() : game.players[1].toString();

  try {
    const updatedGame = await makeMove(getRoomKey(game), userIdForSymbol, index);
    return { game: updatedGame, index, symbol };
  } catch {
    return null;
  }
};

export const restartGame = async (gameId) => {
  const query = resolveGameQuery(gameId);

  const now = new Date();
  const turn = randomTurn();

  const updated = await Game.findOneAndUpdate(
    {
      ...query,
      status: "finished",
      winner: { $ne: "" },
      "players.1": { $exists: true }
    },
    {
      $set: {
        board: Array(9).fill(""),
        status: "playing",
        winner: "",
        result: "",
        finishedAt: null,
        turn,
        turnStartedAt: now,
        rematchVotes: [],
        isProcessing: false,
        frozenPlayer: "",
        powerUpUsed: "",
        powerUpTarget: null,
        powerUps: { X: { freeze: 1, remove: 1 }, O: { freeze: 1, remove: 1 } },
        moveSeq: 0,
        lastMoveId: ""
      },
      $inc: { roundId: 1 }
    },
    { new: true }
  );

  if (!updated) return null;
  invalidateCache(gameId, updated);
  return sanitizeGameForClient(await fetchGame(updated._id));
};
