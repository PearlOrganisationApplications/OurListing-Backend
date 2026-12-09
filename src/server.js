import express from 'express';
import cors from 'cors';
import dns from 'node:dns';
import dotenv from 'dotenv';
import { createServer } from 'http';
import { Server } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

import connectDB from './config/db.js';
import authRoutes from './routes/auth.routes.js';
import buyerRoutes from './routes/buyer.routes.js';
import ownerRoutes from './routes/owner.routes.js';
import brokerRoutes from './routes/broker.routes.js';
import lenderRoutes from './routes/lender.routes.js';
import planRoutes from './routes/plan.routes.js';
import chatRoutes from './routes/chat.routes.js';
import adminRoutes from './routes/admin.routes.js';
import MortgageRoutes from './routes/mortgageRoutes.js'
import initializeChatSocket from './socket/chat.socket.js';
import addressRoutes from './routes/addressRoutes.js'
import assistantRoutes from './routes/assistantRoutes.js'
import propertySearchRoutes from './routes/propertySearch.routes.js'
import emailService from './services/email.service.js'

dotenv.config();
dns.setServers(['8.8.8.8', '1.1.1.1']);

// ─── Path setup ───────────────────────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Connect to MongoDB ───────────────────────────────────────────────────────
connectDB();

// ─── Express app ──────────────────────────────────────────────────────────────
// Ensure uploads directory exists
if (!fs.existsSync('uploads')) {
  fs.mkdirSync('uploads');
}

const app = express();
const PORT = process.env.PORT || 3333;

if (process.env.TRUST_PROXY !== undefined && process.env.TRUST_PROXY !== '') {
  const rawTrustProxy = process.env.TRUST_PROXY.trim().toLowerCase();
  if (rawTrustProxy === 'true') {
    app.set('trust proxy', 1);
  } else if (rawTrustProxy === 'false') {
    app.set('trust proxy', false);
  } else if (/^\d+$/.test(rawTrustProxy)) {
    app.set('trust proxy', Number.parseInt(rawTrustProxy, 10));
  } else {
    app.set('trust proxy', process.env.TRUST_PROXY);
  }
}

// ─── HTTP server ──────────────────────────────────────────────────────────────
// IMPORTANT: Socket.io needs raw http server, not express app directly
const httpServer = createServer(app);

// ─── Socket.io setup ──────────────────────────────────────────────────────────
const io = new Server(httpServer, {
  cors: {
    origin: process.env.CLIENT_URL || '*',
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    credentials: true,
  },
  // MIGRATION NOTE: When scaling horizontally (multiple servers),
  // add Redis adapter here:
  // adapter: createAdapter(pubClient, subClient)
  // Install: npm install @socket.io/redis-adapter
  pingTimeout: 60000,   // how long to wait for pong before disconnect
  pingInterval: 25000,  // how often to ping client
});

// ─── Initialize chat socket ───────────────────────────────────────────────────
initializeChatSocket(io);

// ─── Core middleware ──────────────────────────────────────────────────────────
app.use(cors({
  origin: process.env.CLIENT_URL || '*',
  credentials: true,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// ─── Static files — serve uploads folder ─────────────────────────────────────
app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

// ─── REST Routes ──────────────────────────────────────────────────────────────
app.use('/api', authRoutes);
app.use('/api/user', buyerRoutes);
app.use('/api/owner', ownerRoutes);
app.use('/api/broker', brokerRoutes);
app.use('/api/lender', lenderRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/chats', chatRoutes);
app.use('/api/admin', adminRoutes);
app.use("/api/mortgages",MortgageRoutes);
app.use("/api/address", addressRoutes)
app.use("/api/ai-assistant", assistantRoutes)
app.use("/api/properties", propertySearchRoutes)



// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'success',
    message: 'API is running successfully',
    socketConnections: io.engine.clientsCount,  // bonus — live socket count
  });
});

// ─── Global error handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[Server Error]', err.message);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal server error',
  });
});

// ─── Start server ─────────────────────────────────────────────────────────────
// IMPORTANT: httpServer.listen not app.listen
// app.listen creates its own http server internally
// which means Socket.io never gets attached to it
httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Socket.io ready`);
  if (!emailService.isConfigured()) {
    console.warn('[Mail] SMTP not configured; password reset email endpoints will return 503 until SMTP_* vars are set.');
  }
});