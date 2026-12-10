import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { ServerDB } from './server-db.js';
import { 
  sendAllProjectSubmissionEmails, 
  sendNewProjectAdminAlertEmail, 
  sendServiceRequestConfirmationEmail,
  sendStatusUpdateEmail,
  clearTransporterCache,
  getEmailLogs, 
  loadEnvFile,
  getSmtpConfig,
  getExternalBlockStatus 
} from './emailService.js';
import { startFirebaseBridge } from './firebase-bridge.js';

// Ensure .env is loaded on initialization
loadEnvFile();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Attachments storage directory
const ATTACHMENTS_DIR = path.join(__dirname, '.attachments');
if (!fs.existsSync(ATTACHMENTS_DIR)) {
  try {
    fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  } catch (e) {
    console.error('Failed to create attachments dir:', e);
  }
}

// In-memory metadata map for fast lookups
const attachmentMetaStore = new Map();

// Enable CORS so requests from any client, device or preview host are accepted
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Enable JSON body parsing with large limit for file uploads
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Explicit SEO headers for Google Search Console & crawlers
app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'sitemap.xml'));
});

app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'robots.txt'));
});

// Serve static assets
app.use(express.static(__dirname));

/* ==============================================
   LOCAL SERVER DATABASE (REST APIS)
   Ensures all data is persistently stored on disk
   and never vanishes after logout or cache purge.
============================================== */

// --- 1. Requests API ---
app.get('/api/db/requests', (req, res) => {
  try {
    const { email, status, search } = req.query;
    const requests = ServerDB.getAllRequests({ email, status, search });
    res.json({ success: true, count: requests.length, data: requests });
  } catch (err) {
    console.error('API get requests error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/db/requests/:id', (req, res) => {
  try {
    const request = ServerDB.getRequestById(req.params.id);
    if (!request) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }
    res.json({ success: true, data: request });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/db/requests', async (req, res) => {
  try {
    const saved = ServerDB.saveRequest(req.body);
    
    // Automatically trigger an email to account@mayankzen.in (and confirmation to client if email provided)
    let emailResult = null;
    try {
      emailResult = await sendAllProjectSubmissionEmails(saved);
      console.log(`[Server] Project request [${saved.trackingId}] recorded. Email trigger result:`, {
        adminAlertSent: emailResult?.adminAlert?.sentLive,
        clientConfirmationSent: emailResult?.clientConfirmation?.sentLive
      });
    } catch (err) {
      console.error('[Server] Failed to trigger project request emails:', err);
      emailResult = { success: false, error: err.message };
    }

    res.json({ success: true, data: saved, emailResult });
  } catch (err) {
    console.error('API save request error:', err);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Dedicated endpoint to explicitly notify account@mayankzen.in of a new project request
app.post('/api/notify-new-request', async (req, res) => {
  try {
    const requestData = req.body;
    if (!requestData) {
      return res.status(400).json({ success: false, message: 'Request payload is required.' });
    }
    const result = await sendNewProjectAdminAlertEmail(requestData);
    res.json(result);
  } catch (err) {
    console.error('Admin notification API error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Endpoint to send request confirmation email and admin alert
app.post('/api/send-confirmation-email', async (req, res) => {
  try {
    const requestData = req.body;
    if (!requestData) {
      return res.status(400).json({ success: false, message: 'Request data is required.' });
    }
    const result = await sendAllProjectSubmissionEmails(requestData);
    res.json(result);
  } catch (err) {
    console.error('Confirmation email API error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Email Audit Logs Endpoint
app.get('/api/email/logs', (req, res) => {
  try {
    const logs = getEmailLogs();
    res.json({ success: true, count: logs.length, data: logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// SMTP Configuration Status Endpoint (sanitized, no credentials revealed)
app.get('/api/email/config', (req, res) => {
  try {
    const cfg = getSmtpConfig();
    const blockStatus = getExternalBlockStatus();
    res.json({
      success: true,
      configured: Boolean(cfg.user && cfg.pass),
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      notificationEmail: cfg.notificationEmail,
      hasPassword: Boolean(cfg.pass),
      ...blockStatus
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Trigger a Test Email Endpoint
app.post('/api/email/test', async (req, res) => {
  try {
    const { recipient, type } = req.body;
    const testRequest = {
      trackingId: 'TEST-' + Math.floor(1000 + Math.random() * 9000),
      name: 'Mayank Test Client',
      email: (recipient || 'test@example.com').trim(),
      mobile: '+91 98765 43210',
      service: 'Custom Engineering & Web Architecture',
      budget: 2500,
      status: 'Pending',
      description: 'System connectivity verification from MayankZen Studios backend.',
      attachments: [{ name: 'architecture-brief.pdf', size: 104200 }]
    };

    if (type === 'client') {
      const result = await sendServiceRequestConfirmationEmail(testRequest, { bypassCooldown: true });
      return res.json(result);
    }

    // Default: test both admin alert to account@mayankzen.in and optional client test
    const result = await sendAllProjectSubmissionEmails(testRequest, { bypassCooldown: true });
    res.json(result);
  } catch (err) {
    console.error('Test email API error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Resend Confirmation & Notification Email by Tracking ID
app.post('/api/email/resend/:trackingId', async (req, res) => {
  try {
    let request = ServerDB.getRequestById(req.params.trackingId);
    if (!request && req.body && req.body.trackingId) {
      request = req.body;
      try { ServerDB.saveRequest(request); } catch (e) {}
    }
    if (!request) {
      return res.status(404).json({ success: false, sentLive: false, message: 'Request not found in database' });
    }
    const result = await sendAllProjectSubmissionEmails(request, { bypassCooldown: true });
    res.json(result);
  } catch (err) {
    console.error('Resend email API error:', err);
    res.status(500).json({ success: false, sentLive: false, message: err.message });
  }
});

// Explicit endpoint to send project status update email to client
app.post('/api/email/status-update', async (req, res) => {
  try {
    const { trackingId, newStatus, oldStatus, note, request } = req.body;
    let targetRequest = request || (trackingId ? ServerDB.getRequestById(trackingId) : null);
    if (!targetRequest) {
      return res.status(400).json({ success: false, sentLive: false, message: 'Target request or trackingId required' });
    }
    const result = await sendStatusUpdateEmail(targetRequest, { newStatus, oldStatus, note });
    res.json(result);
  } catch (err) {
    console.error('Status update email API error:', err);
    res.status(500).json({ success: false, sentLive: false, message: err.message });
  }
});

// Clear cached SMTP connections (useful if .env or credentials changed)
app.post('/api/email/clear-cache', (req, res) => {
  try {
    clearTransporterCache();
    loadEnvFile();
    res.json({ success: true, message: 'SMTP transporter cache cleared and .env reloaded.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Trigger a manual sweep of unsent requests from Cloud Firestore & RTDB
app.post('/api/email/sweep', async (req, res) => {
  try {
    const { sweepUnsentRequests } = await import('./firebase-bridge.js');
    await sweepUnsentRequests();
    res.json({ success: true, message: 'Cloud sweep completed.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put('/api/db/requests/:id', async (req, res) => {
  try {
    const old = ServerDB.getRequestById(req.params.id);
    const oldStatus = old?.status;
    const updated = ServerDB.updateRequest(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Request not found' });
    }

    // If status changed and notifyClient is true (or client email exists), dispatch update email
    let emailResult = null;
    if (req.body.notifyClient && updated.email && updated.status !== oldStatus) {
      try {
        emailResult = await sendStatusUpdateEmail(updated, {
          newStatus: updated.status,
          oldStatus,
          note: req.body.statusNote || ''
        });
      } catch (emErr) {
        console.warn('Status update email error:', emErr.message);
      }
    }

    res.json({ success: true, data: updated, emailResult });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/db/requests/:id', (req, res) => {
  try {
    const deleted = ServerDB.deleteRequest(req.params.id);
    res.json({ success: true, deleted });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- 2. Users API (Divided into Admins and Clients) ---
app.get('/api/db/users', (req, res) => {
  try {
    const users = ServerDB.getAllUsers();
    const adminUsers = users.filter(u => u.role === 'admin');
    const clientUsers = users.filter(u => u.role !== 'admin');

    res.json({
      success: true,
      total: users.length,
      adminsCount: adminUsers.length,
      clientsCount: clientUsers.length,
      data: users,
      admins: adminUsers,
      clients: clientUsers
    });
  } catch (err) {
    console.error('API get users error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/db/users/:idOrEmail', (req, res) => {
  try {
    const user = ServerDB.getUserByEmailOrId(req.params.idOrEmail);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    res.json({ success: true, data: user });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/db/users', (req, res) => {
  try {
    const saved = ServerDB.saveUser(req.body);
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.put('/api/db/users/:idOrEmail/role', (req, res) => {
  try {
    const { role } = req.body;
    if (!role || (role !== 'admin' && role !== 'user')) {
      return res.status(400).json({ success: false, message: 'Role must be "admin" or "user"' });
    }
    const updated = ServerDB.updateUserRole(req.params.idOrEmail, role);
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/db/users/:idOrEmail', (req, res) => {
  try {
    const deleted = ServerDB.deleteUser(req.params.idOrEmail);
    if (!deleted) {
      return res.status(400).json({ success: false, message: 'Cannot delete master account or user not found' });
    }
    res.json({ success: true, deleted });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- 3. Chat Messages API ---
app.get('/api/db/messages/:requestId', (req, res) => {
  try {
    const msgs = ServerDB.getMessages(req.params.requestId);
    res.json({ success: true, data: msgs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/db/messages/:requestId', (req, res) => {
  try {
    const saved = ServerDB.saveMessage(req.params.requestId, req.body);
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// --- 4. Approved Admins API ---
app.get('/api/db/admins', (req, res) => {
  try {
    const admins = ServerDB.getApprovedAdmins();
    res.json({ success: true, data: admins });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/db/admins', (req, res) => {
  try {
    const { email, name } = req.body;
    if (!email) return res.status(400).json({ success: false, message: 'Email is required' });
    const list = ServerDB.addApprovedAdmin(email, name);
    res.json({ success: true, data: list });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.delete('/api/db/admins/:email', (req, res) => {
  try {
    const removed = ServerDB.removeApprovedAdmin(req.params.email);
    res.json({ success: true, removed });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- 5. Project Notifications (Feedback) API ---
app.get('/api/db/project-notifications', (req, res) => {
  try {
    const { project, status, search } = req.query;
    const notifications = ServerDB.getProjectNotifications({ project, status, search });
    const unreadCount = notifications.filter(n => (n.status || 'unread') === 'unread').length;
    res.json({ success: true, count: notifications.length, unreadCount, data: notifications });
  } catch (err) {
    console.error('API get project notifications error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/db/project-notifications', (req, res) => {
  try {
    const saved = ServerDB.saveProjectNotification(req.body);
    res.json({ success: true, data: saved });
  } catch (err) {
    console.error('API save project notification error:', err);
    res.status(400).json({ success: false, message: err.message });
  }
});

app.post('/api/db/project-notifications/mark-all-read', (req, res) => {
  try {
    const updatedCount = ServerDB.markAllProjectNotificationsRead();
    res.json({ success: true, updatedCount });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put('/api/db/project-notifications/:id', (req, res) => {
  try {
    const updated = ServerDB.updateProjectNotification(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Project notification not found' });
    }
    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/db/project-notifications/:id', (req, res) => {
  try {
    const deleted = ServerDB.deleteProjectNotification(req.params.id);
    res.json({ success: true, deleted });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// --- 6. Overall System Stats API ---
app.get('/api/db/stats', (req, res) => {
  try {
    const stats = ServerDB.getStats();
    res.json({ success: true, data: stats });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Attachment Upload API
app.post('/api/upload', (req, res) => {
  try {
    const { name, type, size, dataUrl, fileId } = req.body;
    if (!dataUrl) {
      return res.status(400).json({ success: false, message: 'No file data provided' });
    }

    const safeName = (name || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
    const id = fileId || ('att_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9));
    
    // Extract base64 content
    let base64Data = dataUrl;
    let mimeType = type || 'application/octet-stream';

    if (dataUrl.includes(';base64,')) {
      const parts = dataUrl.split(';base64,');
      mimeType = parts[0].replace('data:', '') || mimeType;
      base64Data = parts[1];
    }

    const buffer = Buffer.from(base64Data, 'base64');
    const filePath = path.join(ATTACHMENTS_DIR, id);

    fs.writeFileSync(filePath, buffer);

    const meta = {
      id,
      name: name || safeName,
      type: mimeType,
      size: size || buffer.length,
      createdAt: Date.now()
    };
    attachmentMetaStore.set(id, meta);

    // Also write a meta JSON sidecar for persistence
    try {
      fs.writeFileSync(filePath + '.json', JSON.stringify(meta));
    } catch (e) {}

    const fileUrl = `/api/attachments/${id}`;
    res.json({
      success: true,
      fileId: id,
      fileUrl: fileUrl,
      name: meta.name,
      type: meta.type,
      size: meta.size
    });
  } catch (err) {
    console.error('Upload handler error:', err);
    res.status(500).json({ success: false, message: err.message || 'Upload failed' });
  }
});

// Attachment Retrieval API
app.get('/api/attachments/:id', (req, res) => {
  try {
    const { id } = req.params;
    const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '');
    const filePath = path.join(ATTACHMENTS_DIR, cleanId);

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('Attachment not found');
    }

    let meta = attachmentMetaStore.get(cleanId);
    if (!meta && fs.existsSync(filePath + '.json')) {
      try {
        meta = JSON.parse(fs.readFileSync(filePath + '.json', 'utf8'));
        if (meta) attachmentMetaStore.set(cleanId, meta);
      } catch (e) {}
    }

    const mimeType = meta?.type || 'application/octet-stream';
    const filename = meta?.name || 'attachment';

    res.setHeader('Content-Type', mimeType);
    
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    } else {
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(filename)}"`);
    }

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  } catch (err) {
    console.error('Attachment serve error:', err);
    res.status(500).send('Error reading attachment');
  }
});

// Route handlers for the pages
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'login', 'index.html'));
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'register', 'index.html'));
});

app.get('/request', (req, res) => {
  res.sendFile(path.join(__dirname, 'request', 'index.html'));
});

app.get('/request/:id', (req, res) => {
  res.sendFile(path.join(__dirname, 'request', 'index.html'));
});

app.get('/track', (req, res) => {
  res.sendFile(path.join(__dirname, 'track', 'index.html'));
});

app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard', 'index.html'));
});

// Return 404 for missing static assets instead of serving index.html as text/html
app.get('*', (req, res) => {
  if (/\.(js|mjs|css|map|json|png|jpg|jpeg|gif|svg|ico|webp|woff2?|ttf|eot|wasm)$/i.test(req.path)) {
    return res.status(404).send('Asset not found');
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`MayankZen Studios running at http://0.0.0.0:${PORT}`);
  try {
    startFirebaseBridge();
  } catch (err) {
    console.error('Failed to start Firebase Bridge:', err);
  }
});
