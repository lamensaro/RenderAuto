require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const LOCK_TTL_MS = Number(process.env.LOCK_TTL_MS || 45000);
const MAX_CONSECUTIVE_ERRORS = Number(process.env.MAX_CONSECUTIVE_ERRORS || 3);

// File en mémoire pour démarrer vite (à remplacer par Firestore/SQLite ensuite)
const tasks = new Map(); // taskId -> { id, action, selector, status, workerId, lockedUntil, attempts, lastError }
const workers = new Map(); // workerId -> { lastSeen, activeTaskId, consecutiveErrors, circuitOpen, doneCount, errorCount }

function requireAuth(req, res, next) {
  if (!BRIDGE_TOKEN) {
    return res.status(500).json({ error: "BRIDGE_TOKEN non configuré" });
  }
  const auth = req.headers.authorization || "";
  const expected = `Bearer ${BRIDGE_TOKEN}`;
  const a = Buffer.from(auth);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Non autorisé" });
  }
  next();
}

function releaseExpiredLocks() {
  const now = Date.now();
  for (const task of tasks.values()) {
    if (task.status === "locked" && task.lockedUntil <= now) {
      const prevWorker = workers.get(task.workerId);
      if (prevWorker && prevWorker.activeTaskId === task.id) {
        prevWorker.activeTaskId = null;
      }
      task.status = "pending";
      task.workerId = null;
      task.lockedUntil = 0;
    }
  }
}

function getOrCreateWorker(workerId) {
  if (!workers.has(workerId)) {
    workers.set(workerId, {
      lastSeen: Date.now(),
      activeTaskId: null,
      consecutiveErrors: 0,
      circuitOpen: false,
      doneCount: 0,
      errorCount: 0,
    });
  }
  const w = workers.get(workerId);
  w.lastSeen = Date.now();
  return w;
}

// Ajouter un lot de tâches (ex. depuis un script ou curl)
app.post("/tasks", requireAuth, (req, res) => {
  const items = Array.isArray(req.body?.tasks) ? req.body.tasks : [];
  let added = 0;

  for (const item of items) {
    if (!item?.id || !item?.selector) continue;
    if (tasks.has(item.id)) continue; // Anti-doublon par ID unique
    tasks.set(item.id, {
      id: String(item.id),
      action: item.action || "click",
      selector: String(item.selector),
      status: "pending",
      workerId: null,
      lockedUntil: 0,
      attempts: 0,
      lastError: null,
    });
    added++;
  }

  res.json({ added, total: tasks.size });
});

// Réclamer 1 tâche pour un navigateur précis
app.post("/claim", requireAuth, (req, res) => {
  releaseExpiredLocks();
  const workerId = String(req.body?.workerId || "").trim();
  if (!workerId) {
    return res.status(400).json({ error: "workerId requis" });
  }

  const worker = getOrCreateWorker(workerId);
  if (worker.circuitOpen) {
    return res.status(423).json({ error: "Coupe-circuit actif pour ce worker" });
  }
  if (worker.activeTaskId) {
    return res.status(409).json({ error: "Une tâche est déjà en cours pour ce worker" });
  }

  for (const task of tasks.values()) {
    if (task.status === "pending") {
      task.status = "locked";
      task.workerId = workerId;
      task.lockedUntil = Date.now() + LOCK_TTL_MS;
      task.attempts += 1;
      worker.activeTaskId = task.id;
      return res.json({
        taskId: task.id,
        action: task.action,
        selector: task.selector,
        lockTtlMs: LOCK_TTL_MS,
      });
    }
  }

  return res.status(204).send();
});

// Recevoir le résultat du clic
app.post("/result", requireAuth, (req, res) => {
  const { workerId, taskId, status, error } = req.body || {};
  const task = tasks.get(String(taskId || ""));
  const worker = workers.get(String(workerId || ""));

  if (!task || !worker) {
    return res.status(404).json({ error: "Tâche ou worker introuvable" });
  }

  if (worker.activeTaskId === task.id) {
    worker.activeTaskId = null;
  }

  if (status === "ok") {
    task.status = "done";
    task.workerId = null;
    task.lockedUntil = 0;
    task.lastError = null;
    worker.consecutiveErrors = 0;
    worker.doneCount += 1;
  } else {
    task.lastError = String(error || "erreur_inconnue");
    worker.errorCount += 1;
    worker.consecutiveErrors += 1;

    if (worker.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      worker.circuitOpen = true;
    }

    // Requeue si moins de 3 essais, sinon échec définitif
    if (task.attempts < 3) {
      task.status = "pending";
      task.workerId = null;
      task.lockedUntil = 0;
    } else {
      task.status = "failed";
    }
  }

  res.json({ ok: true, taskStatus: task.status, circuitOpen: worker.circuitOpen });
});

// Réarmer un worker après pause / vérification manuelle
app.post("/workers/:workerId/reset", requireAuth, (req, res) => {
  const worker = workers.get(req.params.workerId);
  if (!worker) return res.status(404).json({ error: "Worker introuvable" });
  worker.consecutiveErrors = 0;
  worker.circuitOpen = false;
  worker.activeTaskId = null;
  res.json({ ok: true, workerId: req.params.workerId });
});

// État rapide des navigateurs et de la file
app.get("/status", requireAuth, (req, res) => {
  releaseExpiredLocks();
  const counts = { pending: 0, locked: 0, done: 0, failed: 0 };
  for (const t of tasks.values()) counts[t.status] = (counts[t.status] || 0) + 1;

  res.json({
    tasks: counts,
    workers: Object.fromEntries(workers.entries()),
  });
});

app.listen(PORT, () => {
  console.log(`Bridge server listening on :${PORT}`);
});