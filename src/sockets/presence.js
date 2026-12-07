const onlineUsers = new Map(); // userId -> Set(socketId)

export const addOnlineSocket = (userId, socketId) => {
  const id = String(userId || "");
  if (!id || !socketId) return false;
  let sockets = onlineUsers.get(id);
  const wasOffline = !sockets || sockets.size === 0;
  if (!sockets) {
    sockets = new Set();
    onlineUsers.set(id, sockets);
  }
  sockets.add(socketId);
  return wasOffline;
};

export const removeOnlineSocket = (userId, socketId) => {
  const id = String(userId || "");
  if (!id) return false;
  const sockets = onlineUsers.get(id);
  if (!sockets) return false;
  sockets.delete(socketId);
  if (sockets.size === 0) {
    onlineUsers.delete(id);
    return true;
  }
  return false;
};

export const isUserOnline = (userId) => {
  const id = String(userId || "");
  if (!id) return false;
  const sockets = onlineUsers.get(id);
  return Boolean(sockets && sockets.size > 0);
};
