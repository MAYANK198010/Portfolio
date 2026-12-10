import { auth, db, realtimeDb, OperationType, handleFirestoreError } from "./firebase.js";
import { initChat } from "./chat.js";
import { downloadAttachment, openAttachmentPreview, formatBytes, getFileIcon } from "./attachments.js";
import { 
  onAuthStateChanged, 
  signOut 
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { 
  doc, getDoc, getDocs, collection, query, limit, updateDoc, setDoc, deleteDoc, addDoc, serverTimestamp 
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
  ref as rtdbRef, get as rtdbGet, child as rtdbChild, update as rtdbUpdate, remove as rtdbRemove
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Toast Helper
function showToast(msg, type = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  const icon = type === 'success' ? 'check-circle' : (type === 'error' ? 'circle-exclamation' : 'info-circle');
  toast.innerHTML = `<i class="fa-solid fa-${icon}"></i> <span>${msg}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(100%)';
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

let allRequests = [];
let allUsers = [];
let allProjectNotifications = [];
let statusChartInstance = null;
let servicesChartInstance = null;
let currentAdminUser = null;

// Admin Verification Check
async function isApprovedAdmin(user) {
  if (!user || !user.email) return false;
  const email = user.email.toLowerCase().trim();
  if (email === 'admin@mayankzen.in' || email === 'mayank198010@gmail.com') return true;

  // 1. Check local approved admins list
  try {
    const localAdmins = JSON.parse(localStorage.getItem('mayankzen_approved_admins') || '[]');
    if (localAdmins.some(a => (typeof a === 'string' ? a : a.email).toLowerCase() === email)) {
      return true;
    }
  } catch (e) {}

  // 2. Check Server Database approved admins
  try {
    const res = await fetch('/api/db/admins');
    if (res.ok) {
      const json = await res.json();
      if (json.data && Array.isArray(json.data)) {
        if (json.data.some(a => (typeof a === 'string' ? a : a.email).toLowerCase() === email)) {
          return true;
        }
      }
    }
  } catch (e) {}

  // 3. Check Server Database user account role
  try {
    const res = await fetch(`/api/db/users/${encodeURIComponent(email)}`);
    if (res.ok) {
      const json = await res.json();
      if (json.data && (json.data.role === 'admin' || json.data.isMaster)) {
        return true;
      }
    }
  } catch (e) {}
  
  // 4. Check Firestore if available
  try {
    const userDoc = await getDoc(doc(db, "users", user.uid));
    if (userDoc.exists() && userDoc.data().role === 'admin') return true;
  } catch (e) {
    console.debug('User role lookup notice:', e?.message || e);
  }

  try {
    const approvedSnap = await getDocs(collection(db, "approvedAdmins"));
    return approvedSnap.docs.some(d => d.data().email?.toLowerCase() === email);
  } catch (e) {
    console.debug('Approved admins remote lookup notice (handled):', e?.message || e);
    return false;
  }
}

// Authentication Listener
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    window.location.href = "/login/?redirect=/admin.html";
    return;
  }

  const isAdmin = await isApprovedAdmin(user);
  if (!isAdmin) {
    showToast("Access Denied: Only Admin (admin@mayankzen.in) can access the Admin Panel. Redirecting to your Dashboard...", "error");
    setTimeout(() => {
      window.location.href = "/dashboard/";
    }, 1500);
    return;
  }

  currentAdminUser = user;
  const displayEl = document.getElementById('adminEmailDisplay');
  if (displayEl) displayEl.textContent = user.email;

  loadRequests();
  loadProjectNotifications();
  loadUsers();
  loadApprovedAdmins();

  // Setup live cross-device sync polling (every 4 seconds)
  if (!window.adminPollTimer) {
    window.adminPollTimer = setInterval(() => {
      if (currentAdminUser) {
        loadRequests(true);
        loadProjectNotifications(true);
        loadUsers(true);
      }
    }, 4000);
  }
});

// Logout Handler
const logoutBtn = document.getElementById('adminLogoutBtn');
if (logoutBtn) {
  logoutBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (window.adminPollTimer) clearInterval(window.adminPollTimer);
    await signOut(auth);
    window.location.href = '/login/';
  });
}

// Load All Requests (Synchronized with Server Database, Firestore & Cache)
async function loadRequests(silent = false) {
  const tableBody = document.getElementById("requestsTable");
  if (!tableBody) return;
  if (!silent) {
    tableBody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:2rem;"><span class="loading"></span> Fetching requests from persistent database...</td></tr>';
  }

  let requestsMap = new Map();

  // 1. Fetch from Persistent Server Database (primary source when Node backend is active)
  try {
    const res = await fetch('/api/db/requests');
    if (res.ok) {
      const json = await res.json();
      if (json.data && Array.isArray(json.data)) {
        json.data.forEach(r => {
          requestsMap.set(r.trackingId, { id: r.trackingId, ...r });
        });
      }
    }
  } catch (apiErr) {
    console.debug("Server DB requests fetch notice:", apiErr);
  }

  // 2. Read local cached requests if any
  try {
    const localList = JSON.parse(localStorage.getItem('mayankzen_local_requests') || '[]');
    localList.forEach(r => {
      if (!requestsMap.has(r.trackingId)) {
        requestsMap.set(r.trackingId, { id: 'local_' + r.trackingId, ...r });
      }
    });
  } catch (e) {
    console.warn("Local storage read error in admin:", e);
  }

  // 5. Merge with Firestore JS SDK if accessible
  try {
    const snapshot = await getDocs(collection(db, "service_requests"));
    snapshot.forEach(docSnap => {
      const data = docSnap.data();
      const tId = data.trackingId || docSnap.id;
      const existing = requestsMap.get(tId) || {};
      requestsMap.set(tId, {
        id: docSnap.id,
        ...existing,
        ...data
      });
    });
  } catch (error) {
    console.debug("Firestore requests sync note:", error?.message || error);
  }

  // 6. Merge with Firebase Realtime Database JS SDK
  try {
    if (realtimeDb) {
      const rtdbSnap = await rtdbGet(rtdbChild(rtdbRef(realtimeDb), "service_requests"));
      if (rtdbSnap.exists()) {
        const val = rtdbSnap.val();
        Object.keys(val).forEach(key => {
          const item = val[key];
          const tId = item.trackingId || key;
          const existing = requestsMap.get(tId) || {};
          requestsMap.set(tId, {
            id: tId,
            ...existing,
            ...item
          });
        });
      }
    }
  } catch (rtdbErr) {
    console.debug("Realtime DB requests sync note:", rtdbErr?.message || rtdbErr);
  }

  // Run cloud database diagnostic check
  checkDatabaseHealth();

  const previousCount = allRequests.length;
  allRequests = Array.from(requestsMap.values());

  // Sort newest first
  allRequests.sort((a, b) => {
    const timeA = a.timestamp?.seconds ? a.timestamp.seconds * 1000 : new Date(a.createdAt || 0).getTime();
    const timeB = b.timestamp?.seconds ? b.timestamp.seconds * 1000 : new Date(b.createdAt || 0).getTime();
    return timeB - timeA;
  });

  // Only avoid re-render if silent and search box is actively typed in
  const searchInput = document.getElementById("requestSearchInput");
  const isSearching = searchInput && document.activeElement === searchInput;
  if (!isSearching) {
    renderMetricsAndCharts();
    filterTable();
  }

  // If new requests arrived while in silent polling, notify admin
  if (silent && previousCount > 0 && allRequests.length > previousCount) {
    showToast(`🔔 New project request received! Total: ${allRequests.length}`, 'info');
  }

  // Synchronize users if not already silent
  if (!silent) {
    loadUsers(true);
  }
}

// Render Metrics and Charts
function renderMetricsAndCharts() {
  let stats = { total: 0, pending: 0, working: 0, completed: 0, pipeline: 0 };
  let serviceCounts = {};

  allRequests.forEach(req => {
    stats.total++;
    const st = (req.status || 'Pending').toLowerCase();
    if (st.includes('pending')) stats.pending++;
    else if (st.includes('working') || st.includes('progress') || st.includes('review')) stats.working++;
    else if (st.includes('complete') || st.includes('done')) stats.completed++;

    stats.pipeline += Number(req.budget) || 0;

    const sName = req.service || 'Custom';
    serviceCounts[sName] = (serviceCounts[sName] || 0) + 1;
  });

  const totalEl = document.getElementById('totalRequests');
  const pendingEl = document.getElementById('pendingCount');
  const activeEl = document.getElementById('activeCount');
  const completeEl = document.getElementById('completeCount');
  const revenueEl = document.getElementById('totalRevenue');

  if (totalEl) totalEl.textContent = stats.total;
  if (pendingEl) pendingEl.textContent = stats.pending;
  if (activeEl) activeEl.textContent = stats.working;
  if (completeEl) completeEl.textContent = stats.completed;
  if (revenueEl) revenueEl.textContent = '₹' + stats.pipeline.toLocaleString('en-IN');

  // Render Status Chart if Chart.js is loaded
  if (typeof Chart !== 'undefined') {
    const statusCtx = document.getElementById('statusChart')?.getContext('2d');
    if (statusCtx) {
      if (statusChartInstance) statusChartInstance.destroy();
      statusChartInstance = new Chart(statusCtx, {
        type: 'doughnut',
        data: {
          labels: ['Pending', 'In Progress', 'Completed'],
          datasets: [{
            data: [stats.pending, stats.working, stats.completed],
            backgroundColor: ['#fbbf24', '#8b5cf6', '#10b981'],
            borderWidth: 0
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { position: 'bottom', labels: { color: '#a1a8c0' } }
          }
        }
      });
    }

    // Render Services Chart
    const servCtx = document.getElementById('servicesChart')?.getContext('2d');
    if (servCtx) {
      if (servicesChartInstance) servicesChartInstance.destroy();
      servicesChartInstance = new Chart(servCtx, {
        type: 'bar',
        data: {
          labels: Object.keys(serviceCounts),
          datasets: [{
            label: 'Requests Count',
            data: Object.values(serviceCounts),
            backgroundColor: '#10b981',
            borderRadius: 6
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            y: { ticks: { color: '#a1a8c0', stepSize: 1 } },
            x: { ticks: { color: '#a1a8c0' } }
          },
          plugins: {
            legend: { display: false }
          }
        }
      });
    }
  }
}

// Render Table
function renderTable(requests) {
  const tableBody = document.getElementById("requestsTable");
  if (!tableBody) return;

  if (requests.length === 0) {
    tableBody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding:2rem; color:var(--text-secondary);">No matching requests found.</td></tr>';
    return;
  }

  tableBody.innerHTML = '';
  requests.forEach(req => {
    const row = document.createElement("tr");
    const dateStr = req.timestamp ? new Date(req.timestamp.seconds * 1000).toLocaleDateString() : (req.createdAt ? new Date(req.createdAt).toLocaleDateString() : 'Recent');
    const statusVal = req.status || 'Pending';

    row.innerHTML = `
      <td><strong style="color: var(--accent-green);">${req.trackingId || 'N/A'}</strong></td>
      <td>
        <div style="font-weight: 600; color: white;">${req.name || 'Anonymous'}</div>
        <div style="font-size: 0.85rem; color: var(--text-secondary);">${req.email || 'No email'}</div>
        <div style="font-size: 0.85rem; color: var(--text-secondary);">${req.mobile || ''}</div>
      </td>
      <td><span style="color: #cbd5e1;">${req.service || 'Web Development'}</span></td>
      <td><strong style="color: var(--accent-green);">₹${(req.budget || 0).toLocaleString('en-IN')}</strong></td>
      <td>
        <select data-id="${req.id}" class="statusSelect" style="background: rgba(0,0,0,0.5); color: white; border: 1px solid var(--primary-purple); border-radius: 6px; padding: 0.4rem 0.6rem;">
          <option value="Pending" ${statusVal === 'Pending' ? 'selected' : ''}>Pending</option>
          <option value="Working" ${statusVal === 'Working' || statusVal === 'In Progress' ? 'selected' : ''}>Working</option>
          <option value="Review" ${statusVal === 'Review' ? 'selected' : ''}>In Review</option>
          <option value="Completed" ${statusVal === 'Completed' ? 'selected' : ''}>Completed</option>
        </select>
      </td>
      <td style="color: var(--text-secondary); font-size: 0.9rem;">${dateStr}</td>
      <td>
        <div style="display: flex; gap: 0.4rem; flex-wrap: wrap;">
          <button class="btn primary btn-sm" onclick="openAdminChat('${req.trackingId}')" title="Chat with Client"><i class="fa-solid fa-comments"></i> Chat</button>
          <button class="btn secondary btn-sm" onclick="openEditRequestModal('${req.id}')" title="Edit Budget/Service/Status"><i class="fa-solid fa-pen-to-square"></i></button>
          <button class="btn secondary btn-sm" onclick="viewRequestDetail('${req.id}')" title="View Full Brief"><i class="fa-solid fa-file-lines"></i></button>
          ${req.mobile ? `<a href="https://wa.me/${req.mobile.replace(/[^0-9]/g, '')}" target="_blank" class="btn secondary btn-sm" style="border-color:#25d366; color:#25d366;" title="WhatsApp Client"><i class="fa-brands fa-whatsapp"></i></a>` : ''}
          <button class="btn secondary btn-sm" onclick="deleteRequestRecord('${req.id}')" style="border-color:#ef4444; color:#ef4444;" title="Delete Request"><i class="fa-solid fa-trash"></i></button>
        </div>
      </td>
    `;
    tableBody.appendChild(row);
  });

  // Attach Status Change Listeners
  document.querySelectorAll(".statusSelect").forEach(select => {
    select.addEventListener("change", async (e) => {
      const id = e.target.dataset.id;
      const newStatus = e.target.value;
      const reqObj = allRequests.find(r => r.id === id || r.trackingId === id);
      const targetKey = (reqObj && reqObj.trackingId) ? reqObj.trackingId : id;

      try {
        // 1. Update Persistent Server DB (primary cross-device store)
        try {
          await fetch(`/api/db/requests/${encodeURIComponent(targetKey)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: newStatus })
          });
        } catch (apiErr) {
          console.debug("Server DB status update note:", apiErr);
        }

        // 2. Update Firestore if accessible
        if (!id.startsWith('local_')) {
          try {
            await updateDoc(doc(db, "service_requests", id), {
              status: newStatus,
              updatedAt: serverTimestamp()
            });
          } catch (fsErr) {
            console.debug("Firestore status sync note:", fsErr?.message || fsErr);
          }
        }

        // 3. Update Firebase Realtime Database via SDK if configured
        if (realtimeDb) {
          try {
            await rtdbUpdate(rtdbChild(rtdbRef(realtimeDb), `service_requests/${targetKey}`), {
              status: newStatus,
              updatedAt: Date.now()
            });
          } catch (rtdbErr) {
            console.debug("Realtime DB status sync note:", rtdbErr?.message || rtdbErr);
          }
        }
        
        // 4. Update local storage cache
        try {
          const localList = JSON.parse(localStorage.getItem('mayankzen_local_requests') || '[]');
          const match = localList.find(r => r.trackingId === targetKey || 'local_' + r.trackingId === id);
          if (match) {
            match.status = newStatus;
            localStorage.setItem('mayankzen_local_requests', JSON.stringify(localList));
          }
        } catch (le) {
          console.debug('Local storage status update note:', le);
        }

        showToast(`Status updated to "${newStatus}"`, 'success');
        
        // Update local dataset and recalculate metrics
        if (reqObj) reqObj.status = newStatus;
        renderMetricsAndCharts();
      } catch (err) {
        console.error("Status update error:", err);
        showToast("Failed to update status: " + err.message, 'error');
      }
    });
  });
}

// Table Filter Handler
window.filterTable = function() {
  const searchTerm = document.getElementById("requestSearchInput")?.value.toLowerCase() || '';
  const statusFilter = document.getElementById("statusFilterSelect")?.value || 'ALL';

  const filtered = allRequests.filter(req => {
    const matchesSearch = 
      (req.name && req.name.toLowerCase().includes(searchTerm)) ||
      (req.email && req.email.toLowerCase().includes(searchTerm)) ||
      (req.trackingId && req.trackingId.toLowerCase().includes(searchTerm)) ||
      (req.service && req.service.toLowerCase().includes(searchTerm));

    const matchesStatus = statusFilter === 'ALL' || req.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  renderTable(filtered);
};

// Edit Request Modal Logic
window.openEditRequestModal = function(id) {
  const req = allRequests.find(r => r.id === id);
  if (!req) return;

  document.getElementById('editReqDocId').value = id;
  document.getElementById('editReqTrackingId').value = req.trackingId || id;
  document.getElementById('editReqService').value = req.service || 'Web Development';
  document.getElementById('editReqBudget').value = req.budget || 0;
  document.getElementById('editReqStatus').value = req.status || 'Pending';

  const noteInput = document.getElementById('editReqStatusNote');
  if (noteInput) noteInput.value = '';

  const notifyCheck = document.getElementById('editReqNotifyEmail');
  if (notifyCheck) {
    notifyCheck.checked = Boolean(req.email && req.email.includes('@'));
  }

  document.getElementById('adminEditModal').classList.add('open');
};

window.closeAdminEditModal = function() {
  document.getElementById('adminEditModal').classList.remove('open');
};

window.handleUpdateRequestSubmit = async function(event) {
  event.preventDefault();
  const id = document.getElementById('editReqDocId').value;
  const trackingId = document.getElementById('editReqTrackingId').value || id;
  const service = document.getElementById('editReqService').value;
  const budget = Number(document.getElementById('editReqBudget').value) || 0;
  const status = document.getElementById('editReqStatus').value;
  const notifyClient = Boolean(document.getElementById('editReqNotifyEmail')?.checked);
  const statusNote = document.getElementById('editReqStatusNote')?.value?.trim() || '';

  try {
    let emailResult = null;

    // 1. Update in Persistent Server DB (using trackingId)
    try {
      const apiRes = await fetch(`/api/db/requests/${encodeURIComponent(trackingId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service, budget, status, notifyClient, statusNote })
      });
      if (apiRes.ok) {
        const json = await apiRes.json();
        if (json.emailResult) {
          emailResult = json.emailResult;
        }
      }
    } catch (apiErr) {
      console.debug("Server DB update notice:", apiErr);
    }

    // 2. Update in Firestore
    if (!id.startsWith('local_')) {
      try {
        await updateDoc(doc(db, "service_requests", id), {
          service,
          budget,
          status,
          updatedAt: serverTimestamp()
        });
      } catch (fsErr) {
        console.debug("Firestore update note:", fsErr?.message || fsErr);
      }
    }

    // 3. Update in local memory & cache
    const req = allRequests.find(r => r.id === id || r.trackingId === trackingId);
    if (req) {
      req.service = service;
      req.budget = budget;
      req.status = status;
    }

    try {
      const localList = JSON.parse(localStorage.getItem('mayankzen_local_requests') || '[]');
      const match = localList.find(r => r.trackingId === trackingId || 'local_' + r.trackingId === id);
      if (match) {
        match.service = service;
        match.budget = budget;
        match.status = status;
        localStorage.setItem('mayankzen_local_requests', JSON.stringify(localList));
      }
    } catch (le) {}

    renderMetricsAndCharts();
    renderTable(allRequests);
    closeAdminEditModal();

    if (emailResult && emailResult.sentLive) {
      showToast(`Project updated & milestone email sent to ${emailResult.recipient || 'client'}!`, 'success');
    } else if (emailResult && emailResult.unblockRequired) {
      showToast("Project updated! (Zoho outbound unblock required at mail.zoho.in/UnblockMe)", "warning");
    } else {
      showToast("Project request updated successfully!", "success");
    }
  } catch (err) {
    console.error("Update request error:", err);
    showToast("Failed to update: " + err.message, "error");
  }
};

// Admin Chat Modal Handlers
window.openAdminChat = function(trackingId) {
  if (!trackingId) {
    showToast("No tracking ID available for this request.", "error");
    return;
  }
  document.getElementById('adminChatTargetId').textContent = trackingId;
  document.getElementById('adminChatModal').classList.add('open');
  initChat(trackingId, 'admin_mayank');
};

window.closeAdminChatModal = function() {
  document.getElementById('adminChatModal').classList.remove('open');
};

// Request Detail Modal Handlers
window.viewRequestDetail = function(id) {
  const req = allRequests.find(r => r.id === id);
  if (!req) return;

  const attachmentsHtml = (req.attachments && req.attachments.length > 0) ? `
    <hr style="border: 0; border-top: 1px solid rgba(255,255,255,0.1); margin: 1rem 0;">
    <h4 style="color: var(--accent-green); margin-bottom: 0.5rem;"><i class="fa-solid fa-paperclip"></i> Attached Client Files (${req.attachments.length}):</h4>
    <div style="display: flex; flex-direction: column; gap: 0.5rem;">
      ${req.attachments.map(att => {
        const fileTarget = att.fileId || att.url || '';
        const safeName = (att.name || 'attachment').replace(/'/g, "\\'");
        const safeTarget = String(fileTarget).replace(/'/g, "\\'");
        return `
        <div style="display: flex; justify-content: space-between; align-items: center; background: rgba(0,0,0,0.4); border: 1px solid rgba(139,92,246,0.3); border-radius: 8px; padding: 0.5rem 0.85rem; font-size: 0.85rem;">
          <div style="display: flex; align-items: center; gap: 0.5rem; overflow: hidden;">
            <i class="${getFileIcon(att.name, att.type)}" style="color: var(--accent-green);"></i>
            <span style="color: white; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 280px;">${att.name}</span>
            <span style="color: var(--text-secondary); font-size: 0.75rem;">(${formatBytes(att.size)})</span>
          </div>
          <div style="display: flex; gap: 0.4rem;">
            <button type="button" class="btn secondary btn-sm" style="padding: 0.25rem 0.6rem; font-size: 0.75rem;" onclick="window.openAttachmentPreview('${safeTarget}', '${safeName}')">
              <i class="fa-solid fa-eye"></i> View
            </button>
            <button type="button" class="btn secondary btn-sm" style="padding: 0.25rem 0.6rem; font-size: 0.75rem;" onclick="window.downloadAttachment('${safeTarget}', '${safeName}')">
              <i class="fa-solid fa-download"></i> Download
            </button>
          </div>
        </div>
      `;
      }).join('')}
    </div>
  ` : '';

  document.getElementById('detailClientName').textContent = `Project Brief: ${req.trackingId || 'N/A'}`;
  document.getElementById('detailContent').innerHTML = `
    <p><strong>Client Name:</strong> ${req.name || 'N/A'}</p>
    <p><strong>Email:</strong> ${req.email || 'N/A'}</p>
    <p><strong>Phone:</strong> ${req.mobile || 'N/A'}</p>
    <p><strong>Service:</strong> ${req.service || 'N/A'}</p>
    <p><strong>Estimated Budget:</strong> ₹${(req.budget || 0).toLocaleString('en-IN')}</p>
    <p><strong>Status:</strong> <span class="status ${(req.status || 'pending').toLowerCase()}">${req.status || 'Pending'}</span></p>
    <p><strong>Submitted Date:</strong> ${req.createdAt ? new Date(req.createdAt).toLocaleString() : 'N/A'}</p>
    <hr style="border: 0; border-top: 1px solid rgba(255,255,255,0.1); margin: 1rem 0;">
    <h4 style="color: var(--accent-green); margin-bottom: 0.5rem;">Project Requirements:</h4>
    <p style="white-space: pre-wrap; background: rgba(0,0,0,0.3); padding: 1rem; border-radius: 8px;">${req.description || 'No description provided.'}</p>
    ${attachmentsHtml}
  `;
  document.getElementById('adminDetailModal').classList.add('open');
};

window.closeAdminDetailModal = function() {
  document.getElementById('adminDetailModal').classList.remove('open');
};

// Delete Request Record
window.deleteRequestRecord = async function(id) {
  if (!confirm("Are you sure you want to permanently delete this project request?")) return;
  const reqObj = allRequests.find(r => r.id === id || r.trackingId === id);
  const targetKey = (reqObj && reqObj.trackingId) ? reqObj.trackingId : id;

  try {
    // 1. Delete from Server Database (using trackingId)
    try {
      await fetch(`/api/db/requests/${encodeURIComponent(targetKey)}`, { method: 'DELETE' });
    } catch (apiErr) {
      console.debug("Server DB delete request error:", apiErr);
    }

    // 2. Delete from Firestore
    if (!id.startsWith('local_')) {
      try {
        await deleteDoc(doc(db, "service_requests", id));
      } catch (fsErr) {
        console.debug("Firestore delete request error:", fsErr?.message || fsErr);
      }
    }

    // 3. Delete from Firebase Realtime Database via SDK if configured
    if (realtimeDb) {
      try {
        await rtdbRemove(rtdbChild(rtdbRef(realtimeDb), `service_requests/${targetKey}`));
      } catch (rtErr) {
        console.debug("Realtime DB delete request error:", rtErr?.message || rtErr);
      }
    }

    // 4. Clear local storage cache
    try {
      const localList = JSON.parse(localStorage.getItem('mayankzen_local_requests') || '[]');
      const filteredLocal = localList.filter(r => r.trackingId !== targetKey && 'local_' + r.trackingId !== id && r.id !== id);
      localStorage.setItem('mayankzen_local_requests', JSON.stringify(filteredLocal));
    } catch (le) {}

    showToast("Request record deleted.", "info");
    allRequests = allRequests.filter(r => r.id !== id && r.trackingId !== targetKey);
    renderMetricsAndCharts();
    filterTable();
  } catch (err) {
    console.error("Delete error:", err);
    showToast("Delete failed: " + err.message, "error");
  }
};

// ==============================================
// USER MANAGEMENT (DIVIDED: ADMINS VS CLIENTS)
// ==============================================
let currentUsersSubTab = 'all';

window.switchUserSubTab = function(subTab) {
  currentUsersSubTab = subTab;
  
  // Update button active states
  const btnAll = document.getElementById('userSubTabAll');
  const btnAdmins = document.getElementById('userSubTabAdmins');
  const btnClients = document.getElementById('userSubTabClients');

  if (btnAll) btnAll.className = subTab === 'all' ? 'btn primary btn-sm active' : 'btn secondary btn-sm';
  if (btnAdmins) btnAdmins.className = subTab === 'admins' ? 'btn primary btn-sm active' : 'btn secondary btn-sm';
  if (btnClients) btnClients.className = subTab === 'clients' ? 'btn primary btn-sm active' : 'btn secondary btn-sm';

  const adminSec = document.getElementById('adminUsersSection');
  const clientSec = document.getElementById('clientUsersSection');

  if (adminSec) adminSec.style.display = (subTab === 'all' || subTab === 'admins') ? 'block' : 'none';
  if (clientSec) clientSec.style.display = (subTab === 'all' || subTab === 'clients') ? 'block' : 'none';
};

// Load and Manage Users from Server Database & Cloud
window.loadUsers = async function(silent = false) {
  const adminTableBody = document.getElementById("adminUsersTable");
  const clientTableBody = document.getElementById("clientUsersTable");

  if (!silent) {
    if (adminTableBody) {
      adminTableBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:1.5rem;"><span class="loading"></span> Loading administrator accounts...</td></tr>';
    }
    if (clientTableBody) {
      clientTableBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:1.5rem;"><span class="loading"></span> Loading client accounts...</td></tr>';
    }
  }

  let usersMap = new Map();

  // 1. Fetch all users from Persistent Server Database
  try {
    const res = await fetch('/api/db/users');
    if (res.ok) {
      const json = await res.json();
      if (json.data && Array.isArray(json.data)) {
        json.data.forEach(u => {
          const key = (u.email || u.id).toLowerCase();
          usersMap.set(key, u);
        });
      }
    }
  } catch (apiErr) {
    console.debug("Server DB users fetch notice:", apiErr);
  }

  // 2. Add default masters
  if (!usersMap.has('admin@mayankzen.in')) {
    usersMap.set('admin@mayankzen.in', {
      id: 'master_admin_main',
      name: 'Studio Admin',
      email: 'admin@mayankzen.in',
      role: 'admin',
      isMaster: true,
      createdAt: 'Primary Admin'
    });
  }
  if (!usersMap.has('mayank198010@gmail.com')) {
    usersMap.set('mayank198010@gmail.com', {
      id: 'master_founder',
      name: 'Mayank (Founder)',
      email: 'mayank198010@gmail.com',
      role: 'admin',
      isMaster: true,
      createdAt: 'Master Account'
    });
  }

  // 3. Merge with Firestore users
  try {
    const snapshot = await getDocs(collection(db, "users"));
    snapshot.forEach(docSnap => {
      const data = docSnap.data();
      const key = (data.email || docSnap.id).toLowerCase();
      const existing = usersMap.get(key) || {};
      usersMap.set(key, {
        id: docSnap.id,
        ...existing,
        ...data
      });
    });
  } catch (error) {
    console.debug("Firestore users query notice:", error?.message || error);
  }

  // 4. Merge all clients from all loaded requests and local storage
  const requestSources = [...(allRequests || [])];
  try {
    const localList = JSON.parse(localStorage.getItem('mayankzen_local_requests') || '[]');
    localList.forEach(r => {
      if (!requestSources.some(existing => existing.trackingId === r.trackingId)) {
        requestSources.push(r);
      }
    });
  } catch (e) {}

  requestSources.forEach(req => {
    if (req.email) {
      const emailLower = req.email.toLowerCase().trim();
      const isMaster = emailLower === 'admin@mayankzen.in' || emailLower === 'mayank198010@gmail.com';
      if (!usersMap.has(emailLower)) {
        const clientUserObj = {
          id: req.id || ('client_' + emailLower.replace(/[^a-zA-Z0-9]/g, '_')),
          name: req.name || emailLower.split('@')[0] || 'Client User',
          email: req.email,
          mobile: req.mobile || '',
          role: isMaster ? 'admin' : 'user',
          isMaster: isMaster,
          createdAt: req.createdAt || 'Recent Client'
        };
        usersMap.set(emailLower, clientUserObj);

        // Auto-persist client user to persistent server database
        fetch('/api/db/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(clientUserObj)
        }).catch(err => console.debug('Sync client user error:', err));
      }
    }
  });

  // Calculate accurate request count for every user
  usersMap.forEach((userObj, key) => {
    const emailLower = (userObj.email || key).toLowerCase().trim();
    const count = requestSources.filter(r => (r.email || '').toLowerCase().trim() === emailLower).length;
    userObj.requestCount = count;
  });

  allUsers = Array.from(usersMap.values());
  renderUsersTables(allUsers);
};

function renderUsersTables(users) {
  const adminTableBody = document.getElementById("adminUsersTable");
  const clientTableBody = document.getElementById("clientUsersTable");
  
  const adminUsers = users.filter(u => {
    const emailLower = (u.email || '').toLowerCase();
    return u.role === 'admin' || emailLower === 'admin@mayankzen.in' || emailLower === 'mayank198010@gmail.com';
  });

  const clientUsers = users.filter(u => {
    const emailLower = (u.email || '').toLowerCase();
    return u.role !== 'admin' && emailLower !== 'admin@mayankzen.in' && emailLower !== 'mayank198010@gmail.com';
  });

  // Update counters in UI
  const totalCountEl = document.getElementById('totalUsersCountBadge');
  const adminCountEl = document.getElementById('adminUsersCountBadge');
  const clientCountEl = document.getElementById('clientUsersCountBadge');
  const adminHeaderCount = document.getElementById('adminUsersHeaderCount');
  const clientHeaderCount = document.getElementById('clientUsersHeaderCount');

  if (totalCountEl) totalCountEl.textContent = users.length;
  if (adminCountEl) adminCountEl.textContent = adminUsers.length;
  if (clientCountEl) clientCountEl.textContent = clientUsers.length;
  if (adminHeaderCount) adminHeaderCount.textContent = adminUsers.length;
  if (clientHeaderCount) clientHeaderCount.textContent = clientUsers.length;

  // --- Render Admin Table ---
  if (adminTableBody) {
    if (adminUsers.length === 0) {
      adminTableBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:1.5rem; color:var(--text-secondary);">No administrator accounts found.</td></tr>';
    } else {
      adminTableBody.innerHTML = '';
      adminUsers.forEach(u => {
        const row = document.createElement("tr");
        const emailLower = (u.email || '').toLowerCase();
        const isMaster = emailLower === 'admin@mayankzen.in' || emailLower === 'mayank198010@gmail.com';
        const dateStr = u.createdAt?.seconds ? new Date(u.createdAt.seconds * 1000).toLocaleDateString() : (typeof u.createdAt === 'string' ? u.createdAt : 'Permanent');

        row.innerHTML = `
          <td>
            <div style="display: flex; align-items: center; gap: 0.75rem;">
              <div style="width: 36px; height: 36px; border-radius: 50%; background: linear-gradient(135deg, #fbbf24, #d97706); display: flex; align-items: center; justify-content: center; font-weight: bold; color: #000; box-shadow: 0 0 10px rgba(251, 191, 36, 0.4);">
                <i class="fa-solid fa-crown" style="font-size: 0.9rem;"></i>
              </div>
              <div>
                <strong style="color: white; font-size: 0.95rem;">${u.name || 'Admin'}</strong>
                ${isMaster ? '<span style="display: block; font-size: 0.75rem; color: #fbbf24; font-weight: 600;">Founder & Master Access</span>' : '<span style="display: block; font-size: 0.75rem; color: var(--text-secondary);">Operations Admin</span>'}
              </div>
            </div>
          </td>
          <td style="color: #f1f5f9; font-weight: 500;">${u.email || 'N/A'}</td>
          <td>
            <span class="status completed" style="margin-bottom: 0; background: rgba(251, 191, 36, 0.15); color: #fbbf24; border-color: rgba(251, 191, 36, 0.4);">
              <i class="fa-solid fa-shield-halved"></i> ${isMaster ? 'Master Founder' : 'Administrator'}
            </span>
          </td>
          <td style="color: var(--text-secondary); font-size: 0.85rem;">${dateStr}</td>
          <td>
            ${isMaster ? '<span style="color: #64748b; font-size: 0.8rem; font-style: italic;"><i class="fa-solid fa-lock"></i> Permanent Master</span>' : `
              <div style="display: flex; gap: 0.4rem;">
                <button class="btn secondary btn-sm" onclick="toggleUserRole('${u.id || u.email}', 'admin')" style="padding: 0.3rem 0.6rem; font-size: 0.75rem; border-color: #f59e0b; color: #f59e0b;" title="Demote to client role">
                  <i class="fa-solid fa-arrow-down"></i> Set Client
                </button>
                <button class="btn secondary btn-sm" onclick="deleteUserAccount('${u.id || u.email}')" style="padding: 0.3rem 0.5rem; font-size: 0.75rem; border-color: #ef4444; color: #ef4444;" title="Delete user">
                  <i class="fa-solid fa-trash"></i>
                </button>
              </div>
            `}
          </td>
        `;
        adminTableBody.appendChild(row);
      });
    }
  }

  // --- Render Client Table ---
  if (clientTableBody) {
    if (clientUsers.length === 0) {
      clientTableBody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:1.5rem; color:var(--text-secondary);">No client accounts registered yet.</td></tr>';
    } else {
      clientTableBody.innerHTML = '';
      clientUsers.forEach(u => {
        const row = document.createElement("tr");
        const dateStr = u.createdAt?.seconds ? new Date(u.createdAt.seconds * 1000).toLocaleDateString() : (typeof u.createdAt === 'string' ? u.createdAt : 'Recent');
        const reqCount = u.requestCount !== undefined ? u.requestCount : allRequests.filter(r => (r.email || '').toLowerCase() === (u.email || '').toLowerCase()).length;

        row.innerHTML = `
          <td>
            <div style="display: flex; align-items: center; gap: 0.75rem;">
              <div style="width: 36px; height: 36px; border-radius: 50%; background: rgba(16, 185, 129, 0.2); border: 1px solid rgba(16, 185, 129, 0.4); display: flex; align-items: center; justify-content: center; font-weight: bold; color: var(--accent-green);">
                ${(u.name || u.email || 'C').charAt(0).toUpperCase()}
              </div>
              <div>
                <strong style="color: white; font-size: 0.95rem;">${u.name || 'Client User'}</strong>
                <span style="display: block; font-size: 0.75rem; color: var(--text-secondary);">Registered Client</span>
              </div>
            </div>
          </td>
          <td style="color: #cbd5e1;">${u.email || 'N/A'}</td>
          <td>
            <span class="status ${reqCount > 0 ? 'completed' : 'pending'}" style="margin-bottom: 0;">
              <i class="fa-solid fa-diagram-project"></i> ${reqCount} ${reqCount === 1 ? 'Request' : 'Requests'}
            </span>
          </td>
          <td style="color: var(--text-secondary); font-size: 0.85rem;">${dateStr}</td>
          <td>
            <div style="display: flex; gap: 0.4rem; flex-wrap: wrap;">
              <button class="btn secondary btn-sm" onclick="toggleUserRole('${u.id || u.email}', 'user')" style="padding: 0.3rem 0.6rem; font-size: 0.75rem; border-color: #fbbf24; color: #fbbf24;" title="Promote to admin role">
                <i class="fa-solid fa-crown"></i> Make Admin
              </button>
              ${reqCount > 0 ? `
                <button class="btn secondary btn-sm" onclick="filterClientRequests('${u.email}')" style="padding: 0.3rem 0.6rem; font-size: 0.75rem;" title="View all requests submitted by this client">
                  <i class="fa-solid fa-eye"></i> Requests
                </button>
              ` : ''}
              <button class="btn secondary btn-sm" onclick="deleteUserAccount('${u.id || u.email}')" style="padding: 0.3rem 0.5rem; font-size: 0.75rem; border-color: #ef4444; color: #ef4444;" title="Delete user">
                <i class="fa-solid fa-trash"></i>
              </button>
            </div>
          </td>
        `;
        clientTableBody.appendChild(row);
      });
    }
  }
}

window.filterUsersTable = function() {
  const searchTerm = document.getElementById("userSearchInput")?.value.toLowerCase().trim() || '';
  if (!searchTerm) {
    renderUsersTables(allUsers);
    return;
  }
  const filtered = allUsers.filter(u => 
    (u.name && u.name.toLowerCase().includes(searchTerm)) ||
    (u.email && u.email.toLowerCase().includes(searchTerm)) ||
    (u.role && u.role.toLowerCase().includes(searchTerm))
  );
  renderUsersTables(filtered);
};

window.filterClientRequests = function(email) {
  if (!email) return;
  switchAdminTab('requests');
  const searchInput = document.getElementById('requestSearchInput') || document.getElementById('searchInput');
  if (searchInput) {
    searchInput.value = email;
    filterTable();
  }
};

window.toggleUserRole = async function(userIdentifier, currentRole) {
  const newRole = currentRole === 'admin' ? 'user' : 'admin';

  try {
    // 1. Update in Persistent Server DB
    try {
      const res = await fetch(`/api/db/users/${encodeURIComponent(userIdentifier)}/role`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: newRole })
      });
      if (!res.ok) {
        const errJson = await res.json();
        throw new Error(errJson.message || 'Server DB role update failed');
      }
    } catch (apiErr) {
      console.debug("Server DB role update notice:", apiErr);
    }

    // 2. Update Firestore if accessible
    try {
      if (!userIdentifier.startsWith('usr_') && !userIdentifier.startsWith('client_') && !userIdentifier.includes('@')) {
        await updateDoc(doc(db, "users", userIdentifier), {
          role: newRole,
          updatedAt: serverTimestamp()
        });
      }
    } catch (fsErr) {
      console.debug("Firestore update role notice:", fsErr?.message || fsErr);
    }

    // 3. Update in local array
    const u = allUsers.find(user => user.id === userIdentifier || user.email === userIdentifier);
    if (u) {
      u.role = newRole;
    }

    showToast(`User role successfully changed to "${newRole.toUpperCase()}"`, 'success');
    renderUsersTables(allUsers);
  } catch (err) {
    console.error("Toggle role error:", err);
    showToast("Failed to change user role: " + err.message, "error");
  }
};

window.deleteUserAccount = async function(userIdentifier) {
  if (!confirm(`Are you sure you want to delete user account "${userIdentifier}"?`)) return;

  try {
    // 1. Delete from Server DB
    try {
      await fetch(`/api/db/users/${encodeURIComponent(userIdentifier)}`, { method: 'DELETE' });
    } catch (apiErr) {
      console.debug("Server DB delete user error:", apiErr);
    }

    // 2. Delete from Firestore if accessible
    try {
      if (!userIdentifier.startsWith('usr_') && !userIdentifier.startsWith('client_') && !userIdentifier.includes('@')) {
        await deleteDoc(doc(db, "users", userIdentifier));
      }
    } catch (fsErr) {
      console.debug("Firestore delete user notice:", fsErr?.message || fsErr);
    }

    allUsers = allUsers.filter(u => u.id !== userIdentifier && u.email !== userIdentifier);
    renderUsersTables(allUsers);
    showToast("User account removed.", "info");
  } catch (err) {
    console.error("Delete user error:", err);
    showToast("Failed to delete user: " + err.message, "error");
  }
};

// Tab Switching
window.switchAdminTab = function(tabName, evt) {
  document.querySelectorAll('.admin-tab-btn').forEach(btn => {
    const isTarget = btn.getAttribute('data-tab') === tabName || (btn.textContent || '').toLowerCase().includes(tabName);
    btn.classList.toggle('active', isTarget);
  });

  if (evt && evt.currentTarget) {
    document.querySelectorAll('.admin-tab-btn').forEach(btn => btn.classList.remove('active'));
    evt.currentTarget.classList.add('active');
  } else if (typeof window !== 'undefined' && window.event && window.event.currentTarget) {
    document.querySelectorAll('.admin-tab-btn').forEach(btn => btn.classList.remove('active'));
    window.event.currentTarget.classList.add('active');
  }

  const requestsTab = document.getElementById('requestsTabContent');
  const notificationsTab = document.getElementById('notificationsTabContent');
  const usersTab = document.getElementById('usersTabContent');
  const adminsTab = document.getElementById('adminsTabContent');
  const emailsTab = document.getElementById('emailsTabContent');

  if (requestsTab) requestsTab.style.display = tabName === 'requests' ? 'block' : 'none';
  if (notificationsTab) notificationsTab.style.display = tabName === 'notifications' ? 'block' : 'none';
  if (usersTab) usersTab.style.display = tabName === 'users' ? 'block' : 'none';
  if (adminsTab) adminsTab.style.display = tabName === 'admins' ? 'block' : 'none';
  if (emailsTab) emailsTab.style.display = tabName === 'emails' ? 'block' : 'none';

  if (tabName === 'users') {
    loadUsers();
  } else if (tabName === 'notifications') {
    loadProjectNotifications();
  } else if (tabName === 'admins') {
    loadApprovedAdmins();
  } else if (tabName === 'requests') {
    loadRequests();
  } else if (tabName === 'emails') {
    loadEmailLogs();
  }
};

// ==============================================
// PROJECT NOTIFICATIONS (FEEDBACK FROM PROJECTS)
// ==============================================
window.loadProjectNotifications = async function(silent = false) {
  const listEl = document.getElementById('projectNotificationsList');
  if (!silent && listEl) {
    listEl.innerHTML = '<div class="card" style="text-align: center; padding: 2rem;"><span class="loading"></span> Loading project notifications...</div>';
  }

  const notifMap = new Map();

  // 1. Primary source: Persistent Server DB
  try {
    const res = await fetch('/api/db/project-notifications');
    if (res.ok) {
      const json = await res.json();
      if (json.data && Array.isArray(json.data)) {
        json.data.forEach(item => {
          if (item && item.id) {
            notifMap.set(item.id, { ...item, sourceStore: 'server_db' });
          }
        });
      }
    }
  } catch (apiErr) {
    console.debug('Server DB project notifications fetch notice:', apiErr);
  }

  // 2. Cloud Firestore sync (bounded query)
  try {
    const q = query(collection(db, 'project_notifications'), limit(100));
    const snapshot = await getDocs(q);
    snapshot.forEach(docSnap => {
      const data = docSnap.data();
      const existing = notifMap.get(docSnap.id) || {};
      const createdAtIso = data.createdAt?.seconds
        ? new Date(data.createdAt.seconds * 1000).toISOString()
        : (data.createdAt || existing.createdAt || new Date().toISOString());
      notifMap.set(docSnap.id, {
        ...existing,
        ...data,
        id: docSnap.id,
        createdAt: createdAtIso,
        inFirestore: true
      });
    });
  } catch (fsErr) {
    try {
      handleFirestoreError(fsErr, OperationType.LIST, 'project_notifications');
    } catch (_) {
      // Structured Firestore error logged; continue with Server DB records
    }
  }

  // 3. Local cache fallback
  try {
    const localItems = JSON.parse(localStorage.getItem('mayankzen_project_notifications') || '[]');
    if (Array.isArray(localItems)) {
      localItems.forEach(item => {
        if (item && item.id && !notifMap.has(item.id)) {
          notifMap.set(item.id, item);
        }
      });
    }
  } catch (localErr) {
    console.debug('Local project notifications read notice:', localErr);
  }

  const prevUnread = allProjectNotifications.filter(n => (n.status || 'unread') === 'unread').length;
  const prevCount = allProjectNotifications.length;

  allProjectNotifications = Array.from(notifMap.values()).sort((a, b) => {
    const tA = new Date(a.createdAt || 0).getTime();
    const tB = new Date(b.createdAt || 0).getTime();
    return tB - tA;
  });

  // Update dynamic Project Filter dropdown options
  const projectFilter = document.getElementById('notifProjectFilter');
  if (projectFilter) {
    const currentVal = projectFilter.value || 'ALL';
    const projects = Array.from(new Set(['VGrand', ...allProjectNotifications.map(n => n.projectName).filter(Boolean)]));
    projectFilter.innerHTML = '<option value="ALL">All Projects</option>' +
      projects.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    if (projects.includes(currentVal) || currentVal === 'ALL') {
      projectFilter.value = currentVal;
    }
  }

  updateProjectNotificationCounters();

  const searchInput = document.getElementById('notifSearchInput');
  const isTyping = searchInput && document.activeElement === searchInput;
  if (!isTyping) {
    filterProjectNotifications();
  }

  const newUnread = allProjectNotifications.filter(n => (n.status || 'unread') === 'unread').length;
  if (silent && prevCount > 0 && newUnread > prevUnread) {
    const latest = allProjectNotifications[0];
    showToast(`New ${latest?.projectName || 'Project'} feedback received!`, 'info');
  }
};

function updateProjectNotificationCounters() {
  const total = allProjectNotifications.length;
  const unread = allProjectNotifications.filter(n => (n.status || 'unread') === 'unread').length;
  const resolved = allProjectNotifications.filter(n => n.status === 'resolved').length;

  const totalEl = document.getElementById('notifTotalCount');
  const unreadEl = document.getElementById('notifUnreadCount');
  const resolvedEl = document.getElementById('notifResolvedCount');
  const tabBadge = document.getElementById('projectNotificationsBadge');

  if (totalEl) totalEl.textContent = String(total);
  if (unreadEl) unreadEl.textContent = String(unread);
  if (resolvedEl) resolvedEl.textContent = String(resolved);
  if (tabBadge) {
    tabBadge.textContent = String(unread);
    tabBadge.style.display = unread > 0 ? 'inline-flex' : 'none';
  }
}

window.filterProjectNotifications = function() {
  const q = (document.getElementById('notifSearchInput')?.value || '').toLowerCase().trim();
  const projectVal = document.getElementById('notifProjectFilter')?.value || 'ALL';
  const statusVal = document.getElementById('notifStatusFilter')?.value || 'ALL';

  const filtered = allProjectNotifications.filter(item => {
    const matchesProject = projectVal === 'ALL' || (item.projectName || '') === projectVal;
    const itemStatus = item.status || 'unread';
    const matchesStatus = statusVal === 'ALL' || itemStatus === statusVal;
    const matchesSearch = !q ||
      (item.projectName || '').toLowerCase().includes(q) ||
      (item.senderName || '').toLowerCase().includes(q) ||
      (item.senderEmail || '').toLowerCase().includes(q) ||
      (item.category || '').toLowerCase().includes(q) ||
      (item.message || '').toLowerCase().includes(q);
    return matchesProject && matchesStatus && matchesSearch;
  });

  renderProjectNotifications(filtered);
};

function renderProjectNotifications(items) {
  const container = document.getElementById('projectNotificationsList');
  if (!container) return;

  if (!items || items.length === 0) {
    container.innerHTML = `
      <div class="card" style="text-align: center; padding: 2.5rem; color: var(--text-secondary);">
        <i class="fa-regular fa-bell-slash" style="font-size: 2rem; color: var(--primary-purple); margin-bottom: 0.75rem; display: block;"></i>
        No project notifications yet. Feedback submitted from <strong>VGrand</strong> (or other project details modals) will appear here instantly.
      </div>
    `;
    return;
  }

  container.innerHTML = items.map(item => {
    const status = item.status || 'unread';
    const isUnread = status === 'unread';
    const isResolved = status === 'resolved';
    const statusBadgeClass = isResolved ? 'completed' : (isUnread ? 'testing' : 'live');
    const statusLabel = isResolved ? 'Resolved' : (isUnread ? 'Unread' : 'Read');
    const dateStr = item.createdAt ? new Date(item.createdAt).toLocaleString() : 'Just now';
    const safeId = escapeHtml(item.id);
    const borderAccent = isUnread ? 'rgba(245, 158, 11, 0.55)' : (isResolved ? 'rgba(16, 185, 129, 0.35)' : 'rgba(139, 92, 246, 0.28)');

    return `
      <div class="card" style="text-align: left; border-color: ${borderAccent}; padding: 1.25rem 1.4rem;">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 0.75rem; margin-bottom: 0.85rem;">
          <div style="display: flex; align-items: center; gap: 0.55rem; flex-wrap: wrap;">
            <span class="status working" style="margin: 0;"><i class="fa-solid fa-gamepad"></i> ${escapeHtml(item.projectName || 'VGrand')}</span>
            <span class="status live" style="margin: 0;">${escapeHtml(item.category || 'Gameplay Feedback')}</span>
            <span class="status ${statusBadgeClass}" style="margin: 0;">${statusLabel}</span>
          </div>
          <span style="font-size: 0.8rem; color: var(--text-secondary);"><i class="fa-regular fa-clock"></i> ${escapeHtml(dateStr)}</span>
        </div>

        <p style="color: var(--text-primary); white-space: pre-wrap; line-height: 1.65; background: rgba(0, 0, 0, 0.25); padding: 0.9rem 1rem; border-radius: 10px; margin: 0 0 0.9rem;">${escapeHtml(item.message)}</p>

        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.85rem;">
          <div style="font-size: 0.84rem; color: var(--text-secondary); display: flex; gap: 1rem; flex-wrap: wrap;">
            <span><i class="fa-solid fa-user" style="color: var(--accent-green);"></i> <strong style="color: white;">${escapeHtml(item.senderName || 'Guest Tester')}</strong></span>
            ${item.senderEmail ? `<span><i class="fa-solid fa-envelope" style="color: var(--primary-purple);"></i> ${escapeHtml(item.senderEmail)}</span>` : ''}
            ${item.projectUrl ? `<a href="${escapeHtml(item.projectUrl)}" target="_blank" rel="noopener noreferrer" style="color: var(--accent-green); text-decoration: none;"><i class="fa-solid fa-arrow-up-right-from-square"></i> Open Project</a>` : ''}
          </div>
          <div style="display: flex; gap: 0.45rem; flex-wrap: wrap;">
            ${isUnread ? `<button type="button" class="btn secondary btn-sm" onclick="updateProjectNotificationStatus('${safeId}', 'read')"><i class="fa-solid fa-check"></i> Mark Read</button>` : ''}
            ${!isResolved ? `<button type="button" class="btn primary btn-sm" onclick="updateProjectNotificationStatus('${safeId}', 'resolved')"><i class="fa-solid fa-circle-check"></i> Resolve</button>` : `<button type="button" class="btn secondary btn-sm" onclick="updateProjectNotificationStatus('${safeId}', 'read')"><i class="fa-solid fa-rotate-left"></i> Reopen</button>`}
            <button type="button" class="btn secondary btn-sm" style="border-color: #ef4444; color: #ef4444;" onclick="deleteProjectNotification('${safeId}')" title="Delete notification"><i class="fa-solid fa-trash"></i></button>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

window.updateProjectNotificationStatus = async function(id, nextStatus) {
  if (!id) return;

  try {
    // 1. Update Server DB
    try {
      await fetch(`/api/db/project-notifications/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus })
      });
    } catch (apiErr) {
      console.debug('Server DB notification status update notice:', apiErr);
    }

    // 2. Update Firestore
    try {
      await updateDoc(doc(db, 'project_notifications', id), {
        status: nextStatus,
        updatedAt: serverTimestamp()
      });
    } catch (fsErr) {
      console.debug('Firestore notification status update notice:', fsErr?.message || fsErr);
    }

    // 3. Update local memory & cache
    const match = allProjectNotifications.find(n => n.id === id);
    if (match) match.status = nextStatus;

    try {
      const localItems = JSON.parse(localStorage.getItem('mayankzen_project_notifications') || '[]');
      const localMatch = localItems.find(n => n.id === id);
      if (localMatch) {
        localMatch.status = nextStatus;
        localStorage.setItem('mayankzen_project_notifications', JSON.stringify(localItems));
      }
    } catch (_) {}

    updateProjectNotificationCounters();
    filterProjectNotifications();
    showToast(`Notification marked as ${nextStatus}.`, 'success');
  } catch (err) {
    showToast('Failed to update notification: ' + err.message, 'error');
  }
};

window.markAllProjectNotificationsRead = async function() {
  const unreadItems = allProjectNotifications.filter(n => (n.status || 'unread') === 'unread');
  if (unreadItems.length === 0) {
    showToast('All project notifications are already read.', 'info');
    return;
  }

  try {
    await fetch('/api/db/project-notifications/mark-all-read', { method: 'POST' }).catch(() => {});
    for (const item of unreadItems) {
      item.status = 'read';
      if (item.inFirestore) {
        await updateDoc(doc(db, 'project_notifications', item.id), {
          status: 'read',
          updatedAt: serverTimestamp()
        }).catch(() => {});
      }
    }
    try {
      const localItems = JSON.parse(localStorage.getItem('mayankzen_project_notifications') || '[]');
      localItems.forEach(item => {
        if ((item.status || 'unread') === 'unread') item.status = 'read';
      });
      localStorage.setItem('mayankzen_project_notifications', JSON.stringify(localItems));
    } catch (_) {}

    updateProjectNotificationCounters();
    filterProjectNotifications();
    showToast(`Marked ${unreadItems.length} notification(s) as read.`, 'success');
  } catch (err) {
    showToast('Failed to mark all read: ' + err.message, 'error');
  }
};

window.deleteProjectNotification = async function(id) {
  if (!id || !confirm('Delete this project notification permanently?')) return;

  try {
    await fetch(`/api/db/project-notifications/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    await deleteDoc(doc(db, 'project_notifications', id)).catch(() => {});

    try {
      const localItems = JSON.parse(localStorage.getItem('mayankzen_project_notifications') || '[]');
      localStorage.setItem(
        'mayankzen_project_notifications',
        JSON.stringify(localItems.filter(item => item.id !== id))
      );
    } catch (_) {}

    allProjectNotifications = allProjectNotifications.filter(item => item.id !== id);
    updateProjectNotificationCounters();
    filterProjectNotifications();
    showToast('Project notification deleted.', 'info');
  } catch (err) {
    showToast('Failed to delete notification: ' + err.message, 'error');
  }
};

// Email Logs & SMTP Management
window.loadEmailLogs = async function() {
  const tbody = document.getElementById('emailLogsTable');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 2rem;"><span class="loading"></span> Fetching dispatch records...</td></tr>';
  
  try {
    const res = await fetch('/api/email/logs');
    if (!res.ok) throw new Error('Failed to fetch email logs');
    const json = await res.json();
    const logs = json.data || [];

    if (logs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; padding: 2rem; color: var(--text-secondary);">No email dispatches recorded yet.</td></tr>';
      return;
    }

    tbody.innerHTML = logs.map(log => {
      const timeStr = log.timestamp ? new Date(log.timestamp).toLocaleString() : 'N/A';
      const statusBadge = log.sentLive
        ? `<span class="status completed" style="background: rgba(16, 185, 129, 0.2); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.4);"><i class="fa-solid fa-check"></i> Sent Live</span>`
        : (log.unblockRequired
            ? `<span class="status pending" style="background: rgba(234, 179, 8, 0.2); color: #facc15; border: 1px solid rgba(234, 179, 8, 0.4);"><i class="fa-solid fa-triangle-exclamation"></i> Unblock Needed</span>`
            : `<span class="status in-review" style="background: rgba(148, 163, 184, 0.2); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.4);"><i class="fa-solid fa-clock"></i> Queued</span>`);

      const typeBadge = (log.type === 'admin_alert' || log.recipient === 'account@mayankzen.in')
        ? `<span class="status" style="background: rgba(14, 165, 233, 0.2); color: #38bdf8; border: 1px solid rgba(14, 165, 233, 0.4);"><i class="fa-solid fa-bell"></i> Admin Alert</span>`
        : `<span class="status" style="background: rgba(168, 85, 247, 0.2); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.4);"><i class="fa-solid fa-envelope"></i> Client Confirm</span>`;

      const errInfo = log.error 
        ? `<span style="color: #f87171; font-size: 0.8rem; word-break: break-all;">${escapeHtml(log.error)}</span>`
        : `<span style="color: #34d399; font-size: 0.8rem;"><i class="fa-solid fa-circle-check"></i> Accepted by SMTP</span>`;

      return `
        <tr>
          <td style="font-size: 0.8rem; color: var(--text-secondary); white-space: nowrap;">${timeStr}</td>
          <td>${typeBadge}</td>
          <td><strong>${escapeHtml(log.recipient || 'N/A')}</strong></td>
          <td><span style="font-family: monospace; color: #00f0ff;">${escapeHtml(log.trackingId || 'N/A')}</span></td>
          <td style="font-size: 0.85rem;">${escapeHtml(log.service || 'N/A')}</td>
          <td>${statusBadge}</td>
          <td style="max-width: 250px;">${errInfo}</td>
          <td>
            <button class="btn secondary btn-sm" onclick="resendConfirmationEmail('${escapeHtml(log.trackingId)}')">
              <i class="fa-solid fa-rotate-right"></i> Resend
            </button>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; color: #f87171; padding: 2rem;">Error: ${err.message}</td></tr>`;
  }
};

window.triggerTestEmail = async function() {
  const input = document.getElementById('testEmailRecipient');
  const btn = document.getElementById('sendTestEmailBtn');
  const statusDiv = document.getElementById('testEmailStatus');
  const email = (input?.value || 'account@mayankzen.in').trim();

  btn.disabled = true;
  btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Dispatching Test...';
  if (statusDiv) {
    statusDiv.style.display = 'block';
    statusDiv.style.color = 'var(--text-secondary)';
    statusDiv.innerHTML = 'Connecting to SMTP server (smtp.zoho.in:465/587)...';
  }

  try {
    const res = await fetch('/api/email/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: email })
    });
    const data = await res.json();

    const ok = Boolean(data.sentLive || data.adminAlert?.sentLive || data.clientConfirmation?.sentLive);
    if (ok) {
      showToast(`Test alert successfully delivered to ${email}!`, 'success');
      if (statusDiv) {
        statusDiv.style.color = '#34d399';
        statusDiv.innerHTML = `<i class="fa-solid fa-circle-check"></i> <strong>Success:</strong> Live test alert dispatched via SMTP! Delivered to: <strong>${escapeHtml(email)}</strong>.`;
      }
    } else if (data.unblockRequired || data.adminAlert?.unblockRequired || data.clientConfirmation?.unblockRequired) {
      showToast('Zoho outbound verification notice', 'warning');
      if (statusDiv) {
        statusDiv.style.color = '#facc15';
        statusDiv.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> <strong>Zoho Unblock Required:</strong> <a href="https://mail.zoho.in/UnblockMe" target="_blank" style="color: #00f0ff; text-decoration: underline; font-weight: 700;">Click here to unblock outbound emails at mail.zoho.in/UnblockMe</a>.`;
      }
    } else {
      const errMsg = data.error || data.adminAlert?.error || data.clientConfirmation?.error || 'Dispatched and recorded in audit log.';
      showToast(`Email status: ${errMsg}`, 'info');
      if (statusDiv) {
        statusDiv.style.color = '#cbd5e1';
        statusDiv.innerHTML = `<i class="fa-solid fa-info-circle"></i> Result: ${escapeHtml(errMsg)}`;
      }
    }
    loadEmailLogs();
  } catch (err) {
    showToast('Failed to dispatch test alert: ' + err.message, 'error');
    if (statusDiv) {
      statusDiv.style.color = '#f87171';
      statusDiv.innerHTML = `<i class="fa-solid fa-circle-xmark"></i> Failed: ${err.message}`;
    }
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send Test Alert';
  }
};

window.resendConfirmationEmail = async function(trackingId) {
  if (!trackingId || trackingId === 'N/A') return;
  showToast(`Resending email for ${trackingId}...`, 'info');
  try {
    const matchedReq = allRequests.find(r => r.trackingId === trackingId);
    const res = await fetch(`/api/email/resend/${encodeURIComponent(trackingId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(matchedReq || {})
    });
    const data = await res.json();
    const sent = Boolean(data.sentLive || data.clientSent || data.adminSent);
    if (sent) {
      showToast(`Confirmation email for ${trackingId} resent successfully!`, 'success');
    } else if (data.unblockRequired) {
      showToast(`Zoho unblock needed: Visit mail.zoho.in/UnblockMe`, 'warning');
    } else {
      showToast(`Email status: ${data.error || data.status || 'Recorded in logs'}`, 'info');
    }
    loadEmailLogs();
  } catch (e) {
    showToast('Resend failed: ' + e.message, 'error');
  }
};

window.clearSmtpCache = async function() {
  showToast('Reconnecting SMTP transporter...', 'info');
  try {
    const res = await fetch('/api/email/clear-cache', { method: 'POST' });
    const json = await res.json();
    showToast(json.message || 'SMTP cache reset.', 'success');
    loadEmailLogs();
  } catch (e) {
    showToast('Failed to reset SMTP: ' + e.message, 'error');
  }
};

window.sweepAndRetryPending = async function() {
  showToast('Sweeping cloud database for new requests...', 'info');
  try {
    const res = await fetch('/api/email/sweep', { method: 'POST' });
    const json = await res.json();
    showToast(json.message || 'Cloud requests synced and processed.', 'success');
    loadRequests();
    loadEmailLogs();
  } catch (e) {
    showToast('Failed to sync cloud requests: ' + e.message, 'error');
  }
};

// Manage Approved Admins
async function loadApprovedAdmins() {
  const container = document.getElementById('adminsList');
  if (!container) return;

  const adminsMap = new Map();

  // Always include primary master admin & founder
  adminsMap.set('admin@mayankzen.in', {
    id: 'master_admin_main',
    email: 'admin@mayankzen.in',
    isMaster: true,
    source: 'system'
  });

  adminsMap.set('mayank198010@gmail.com', {
    id: 'master_founder',
    email: 'mayank198010@gmail.com',
    isMaster: true,
    source: 'system'
  });

  // 1. Fetch from Server DB
  try {
    const res = await fetch('/api/db/admins');
    if (res.ok) {
      const json = await res.json();
      if (json.data && Array.isArray(json.data)) {
        json.data.forEach(a => {
          const email = typeof a === 'string' ? a : a.email;
          if (email) {
            adminsMap.set(email.toLowerCase(), {
              id: 'srv_' + email,
              email,
              isMaster: email.toLowerCase() === 'mayank198010@gmail.com' || email.toLowerCase() === 'admin@mayankzen.in',
              source: 'server_db'
            });
          }
        });
      }
    }
  } catch (apiErr) {
    console.debug("Server DB admins fetch notice:", apiErr);
  }

  // 2. Retrieve cached local admins
  let localAdmins = [];
  try {
    localAdmins = JSON.parse(localStorage.getItem('mayankzen_approved_admins') || '[]');
  } catch (e) {
    localAdmins = [];
  }

  localAdmins.forEach(item => {
    const email = typeof item === 'string' ? item : item.email;
    if (email && !adminsMap.has(email.toLowerCase())) {
      adminsMap.set(email.toLowerCase(), {
        id: typeof item === 'object' && item.id ? item.id : 'local_' + email,
        email: email,
        isMaster: false,
        source: 'local'
      });
    }
  });

  // 3. Firestore query
  try {
    const snapshot = await getDocs(collection(db, "approvedAdmins"));
    snapshot.forEach(docSnap => {
      const data = docSnap.data();
      if (data && data.email) {
        adminsMap.set(data.email.toLowerCase(), {
          id: docSnap.id,
          email: data.email,
          isMaster: data.email.toLowerCase() === 'mayank198010@gmail.com' || data.email.toLowerCase() === 'admin@mayankzen.in',
          source: 'cloud'
        });
      }
    });
  } catch (err) {
    console.debug("Remote approvedAdmins query note:", err?.message || err);
  }

  const adminsList = Array.from(adminsMap.values());

  let html = '';
  adminsList.forEach(admin => {
    if (admin.isMaster) {
      html += `
        <div style="padding: 0.75rem 1rem; background: rgba(0,0,0,0.3); border-radius: 8px; display: flex; justify-content: space-between; align-items: center;">
          <span><strong>${admin.email}</strong> <span style="font-size: 0.75rem; color: var(--accent-green); margin-left: 0.25rem;">(Founder / Master)</span></span>
          <span class="status completed" style="margin-bottom: 0;">Master</span>
        </div>
      `;
    } else {
      html += `
        <div style="padding: 0.75rem 1rem; background: rgba(0,0,0,0.3); border-radius: 8px; display: flex; justify-content: space-between; align-items: center;">
          <span>${admin.email}</span>
          <button onclick="removeApprovedAdmin('${admin.id}', '${admin.email}')" class="btn secondary btn-sm" style="border-color:#ef4444; color:#ef4444; padding:0.25rem 0.5rem;"><i class="fa-solid fa-user-minus"></i> Remove</button>
        </div>
      `;
    }
  });

  container.innerHTML = html;
}

window.addApprovedAdmin = async function() {
  const input = document.getElementById('newAdminEmail');
  const email = input?.value.trim().toLowerCase();
  if (!email || !email.includes('@')) {
    showToast("Please enter a valid email address.", "error");
    return;
  }

  // 1. Add to Server DB
  try {
    await fetch('/api/db/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    // Also promote in users table
    await fetch(`/api/db/users/${encodeURIComponent(email)}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' })
    });
  } catch (apiErr) {
    console.debug("Server DB add admin error:", apiErr);
  }

  // 2. Save to local storage cache immediately
  try {
    const localAdmins = JSON.parse(localStorage.getItem('mayankzen_approved_admins') || '[]');
    if (!localAdmins.some(a => (typeof a === 'string' ? a : a.email).toLowerCase() === email)) {
      localAdmins.push({ id: 'local_' + Date.now(), email: email, addedAt: new Date().toISOString() });
      localStorage.setItem('mayankzen_approved_admins', JSON.stringify(localAdmins));
    }
  } catch (e) {}

  // 3. Attempt Firestore remote add
  try {
    await addDoc(collection(db, "approvedAdmins"), {
      email,
      addedAt: serverTimestamp(),
      addedBy: currentAdminUser?.email || 'master'
    });
  } catch (err) {
    console.debug("Approved admins remote save note:", err?.message || err);
  }

  showToast(`Granted admin rights to ${email}`, 'success');
  if (input) input.value = '';
  loadApprovedAdmins();
  loadUsers();
};

window.removeApprovedAdmin = async function(id, email) {
  if (!confirm(`Revoke admin rights for ${email || 'this account'}?`)) return;

  // 1. Remove from Server DB
  try {
    await fetch(`/api/db/admins/${encodeURIComponent(email)}`, { method: 'DELETE' });
    await fetch(`/api/db/users/${encodeURIComponent(email)}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'user' })
    });
  } catch (apiErr) {
    console.debug("Server DB remove admin error:", apiErr);
  }

  // 2. Remove from local cache
  try {
    const localAdmins = JSON.parse(localStorage.getItem('mayankzen_approved_admins') || '[]');
    const filtered = localAdmins.filter(a => {
      const aEmail = typeof a === 'string' ? a : a.email;
      const aId = typeof a === 'object' ? a.id : null;
      return aEmail?.toLowerCase() !== email?.toLowerCase() && aId !== id;
    });
    localStorage.setItem('mayankzen_approved_admins', JSON.stringify(filtered));
  } catch (e) {}

  // 3. Attempt Firestore remote delete
  if (id && !id.startsWith('local_') && !id.startsWith('srv_')) {
    try {
      await deleteDoc(doc(db, "approvedAdmins", id));
    } catch (err) {
      console.debug("Remote delete notice:", err?.message || err);
    }
  }

  showToast("Admin access revoked.", "info");
  loadApprovedAdmins();
  loadUsers();
};

// Export Requests to CSV
window.exportRequestsCSV = function() {
  if (allRequests.length === 0) {
    showToast("No requests to export.", "info");
    return;
  }

  const headers = ["Tracking ID", "Client Name", "Email", "Phone", "Service", "Budget (INR)", "Status", "Date", "Description"];
  const rows = allRequests.map(r => [
    `"${r.trackingId || ''}"`,
    `"${(r.name || '').replace(/"/g, '""')}"`,
    `"${(r.email || '').replace(/"/g, '""')}"`,
    `"${(r.mobile || '').replace(/"/g, '""')}"`,
    `"${(r.service || '').replace(/"/g, '""')}"`,
    r.budget || 0,
    `"${r.status || 'Pending'}"`,
    `"${r.createdAt || ''}"`,
    `"${(r.description || '').replace(/"/g, '""')}"`
  ]);

  const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows.map(e => e.join(","))].join("\n");
  const encodedUri = encodeURI(csvContent);
  const link = document.createElement("a");
  link.setAttribute("href", encodedUri);
  link.setAttribute("download", `MayankZen_Requests_${new Date().toISOString().slice(0,10)}.csv`);
  document.body.appendChild(link);
  link.click();
  link.remove();
  showToast("CSV export downloaded!", "success");
};

window.refreshData = function() {
  loadRequests();
  loadProjectNotifications();
  loadUsers();
  checkDatabaseHealth();
  showToast("Data refreshed", "info");
};

// Database Health & Sync Diagnostic Functions
async function checkDatabaseHealth() {
  const fsBadge = document.getElementById('firestoreBadge');
  const rtdbBadge = document.getElementById('rtdbBadge');
  const srvBadge = document.getElementById('serverDbBadge');
  const guidePanel = document.getElementById('ruleGuidePanel');
  const rtdbInput = document.getElementById('rtdbUrlInput');

  if (rtdbInput && !rtdbInput.value) {
    const savedUrl = localStorage.getItem('mayankzen_custom_rtdb_url');
    rtdbInput.value = savedUrl || "https://gen-lang-client-0252012026-default-rtdb.firebaseio.com";
  }

  let firestoreOk = false;
  let rtdbOk = false;
  let serverDbOk = false;

  // 1. Test Firestore via SDK
  try {
    await getDocs(collection(db, "service_requests"));
    firestoreOk = true;
  } catch (fsErr) {
    console.debug("Firestore test notice:", fsErr?.message || fsErr);
  }

  if (fsBadge) {
    if (firestoreOk) {
      fsBadge.style.background = 'rgba(16, 185, 129, 0.2)';
      fsBadge.style.color = '#34d399';
      fsBadge.style.border = '1px solid rgba(16, 185, 129, 0.4)';
      fsBadge.innerHTML = '<i class="fa-solid fa-circle-check"></i> Firestore: Connected';
    } else {
      fsBadge.style.background = 'rgba(239, 68, 68, 0.2)';
      fsBadge.style.color = '#fca5a5';
      fsBadge.style.border = '1px solid rgba(239, 68, 68, 0.4)';
      fsBadge.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> Firestore: Check Rules';
    }
  }

  // 2. Test Realtime Database (with non-blocking 3.5s timeout)
  if (realtimeDb) {
    try {
      const rtdbPromise = rtdbGet(rtdbChild(rtdbRef(realtimeDb), "service_requests"));
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('RTDB connection timeout')), 3500));
      await Promise.race([rtdbPromise, timeoutPromise]);
      rtdbOk = true;
    } catch (rtErr) {
      console.debug("Realtime DB check notice:", rtErr?.message || rtErr);
    }
  }

  if (rtdbBadge) {
    if (rtdbOk) {
      rtdbBadge.style.background = 'rgba(16, 185, 129, 0.2)';
      rtdbBadge.style.color = '#34d399';
      rtdbBadge.style.border = '1px solid rgba(16, 185, 129, 0.4)';
      rtdbBadge.innerHTML = '<i class="fa-solid fa-circle-check"></i> Realtime DB: Connected';
    } else {
      rtdbBadge.style.background = 'rgba(245, 158, 11, 0.2)';
      rtdbBadge.style.color = '#fbbf24';
      rtdbBadge.style.border = '1px solid rgba(245, 158, 11, 0.4)';
      rtdbBadge.innerHTML = '<i class="fa-solid fa-circle-info"></i> Realtime DB: Standby (Optional)';
      rtdbBadge.title = 'Realtime Database is optional; Firestore and Server DB provide full real-time and persistent storage.';
    }
  }

  // 3. Test Persistent Server Database
  try {
    const srvCheck = await fetch('/api/db/requests');
    if (srvCheck.ok) serverDbOk = true;
  } catch (srvErr) {
    console.debug("Server DB check notice:", srvErr);
  }

  if (srvBadge) {
    if (serverDbOk) {
      srvBadge.style.background = 'rgba(16, 185, 129, 0.2)';
      srvBadge.style.color = '#34d399';
      srvBadge.style.border = '1px solid rgba(16, 185, 129, 0.4)';
      srvBadge.innerHTML = '<i class="fa-solid fa-circle-check"></i> Server DB: Active';
    } else {
      srvBadge.style.background = 'rgba(239, 68, 68, 0.2)';
      srvBadge.style.color = '#fca5a5';
      srvBadge.style.border = '1px solid rgba(239, 68, 68, 0.4)';
      srvBadge.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> Server DB: Offline';
    }
  }

  // Show the guide panel automatically only if primary Firestore connection needs attention
  if (!firestoreOk && guidePanel && guidePanel.style.display !== 'block') {
    guidePanel.style.display = 'block';
  }
}

window.saveRtdbUrl = function() {
  const input = document.getElementById('rtdbUrlInput');
  if (input && input.value.trim()) {
    const url = input.value.trim();
    localStorage.setItem('mayankzen_custom_rtdb_url', url);
    showToast('Realtime Database URL saved! Reconnecting...', 'info');
    setTimeout(() => {
      window.location.reload();
    }, 600);
  }
};

window.toggleRuleGuide = function() {
  const panel = document.getElementById('ruleGuidePanel');
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
  }
};

window.copyFirestoreRules = function() {
  const rules = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function isSignedIn() { return request.auth != null; }
    function isAdmin() {
      return isSignedIn() && (
        request.auth.token.email == 'admin@mayankzen.in' ||
        request.auth.token.email == 'mayank198010@gmail.com'
      );
    }
    match /service_requests/{requestId} {
      allow read: if true;
      allow create: if request.resource.data.trackingId is string;
      allow update, delete: if isAdmin();
    }
    match /users/{userId} {
      allow read, write: if isSignedIn() && (request.auth.uid == userId || isAdmin());
    }
    match /approvedAdmins/{adminId} {
      allow read: if isSignedIn();
      allow write: if isAdmin();
    }
    match /chat_rooms/{roomId} {
      allow read, write: if true;
      match /messages/{messageId} {
        allow read, write: if true;
      }
    }
    match /{document=**} {
      allow read, write: if false;
    }
  }
}`;
  navigator.clipboard.writeText(rules);
  showToast('Secure Firestore rules copied to clipboard!', 'success');
};

window.copyRtdbRules = function() {
  const rules = `{
  "rules": {
    "service_requests": {
      ".read": true,
      "$requestId": {
        ".write": "!data.exists() || (auth != null && (auth.token.email == 'admin@mayankzen.in' || auth.token.email == 'mayank198010@gmail.com'))",
        ".validate": "newData.hasChildren(['trackingId', 'name'])"
      }
    },
    "chats": {
      ".read": true,
      "$requestId": {
        ".read": true,
        ".write": true,
        "$messageId": {
          ".read": true,
          ".write": true
        }
      }
    },
    "users": {
      "$userId": {
        ".read": "auth != null && (auth.uid == $userId || auth.token.email == 'admin@mayankzen.in' || auth.token.email == 'mayank198010@gmail.com')",
        ".write": "auth != null && (auth.uid == $userId || auth.token.email == 'admin@mayankzen.in' || auth.token.email == 'mayank198010@gmail.com')"
      }
    }
  }
}`;
  navigator.clipboard.writeText(rules);
  showToast('Secure Realtime DB rules copied to clipboard!', 'success');
};

