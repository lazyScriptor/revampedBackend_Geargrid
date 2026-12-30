import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import { corsOrigins } from "../config/cors-config.js";

let ioInstance = null;

const parseCookieHeader = (rawCookieHeader) => {
  if (!rawCookieHeader) return {};
  return rawCookieHeader.split(";").reduce((acc, part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return acc;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    acc[key] = val;
    return acc;
  }, {});
};

// Verify the JWT during the socket.io handshake.
// The token may come in the client's `auth.token` or in the Cookie header (matches HTTP auth).
// Either can be out of date while the other is good, so the first one that is valid is used.
export const authenticateSocket = (socket, next) => {
  const { auth, headers, query } = socket.handshake;
  let cookieToken;
  try {
    cookieToken = parseCookieHeader(headers?.cookie).accessToken;
  } catch {
    // A cookie that cannot be read is the same as no cookie.
  }
  const tokens = [auth?.token, cookieToken, query?.token].filter(Boolean);
  if (!tokens.length) {
    return next(new Error("Unauthorized: no access token on handshake"));
  }
  for (const token of tokens) {
    try {
      socket.user = jwt.verify(token, process.env.JWT_SECRET);
      return next();
    } catch {
      // Try the next one.
    }
  }
  next(new Error("Unauthorized: invalid or expired token"));
};

export const initSocketServer = (httpServer) => {
  ioInstance = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (corsOrigins.includes(origin)) return callback(null, true);
        return callback(new Error(`Socket CORS: origin "${origin}" not allowed`));
      },
      credentials: true,
    },
    // Heartbeat tuning — defaults are fine but slightly more lenient for long-running jobs.
    pingInterval: 25_000,
    pingTimeout: 60_000,
  });

  ioInstance.use(authenticateSocket);

  ioInstance.on("connection", (socket) => {
    const { userId, tenantDbName } = socket.user || {};

    if (userId && tenantDbName) {
      socket.join(`tenant:${tenantDbName}:user:${userId}`);
    } else if (userId) {
      socket.join(`user:${userId}`);
    }
    if (tenantDbName) socket.join(`tenant:${tenantDbName}`);

    // eslint-disable-next-line no-console
    console.log(
      `🔌 socket connected user=${userId} tenant=${tenantDbName} id=${socket.id}`,
    );

    socket.on("disconnect", (reason) => {
      // eslint-disable-next-line no-console
      console.log(`🔌 socket disconnected user=${userId} reason=${reason}`);
    });
  });

  return ioInstance;
};

export const getIo = () => {
  if (!ioInstance) {
    throw new Error("socket.io not initialized — call initSocketServer first");
  }
  return ioInstance;
};
