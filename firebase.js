// Firebase SDK imports - Unified provisioned configuration
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, onAuthStateChanged, GoogleAuthProvider } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { getFirestore, doc, getDocFromServer } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";

// Configured from firebase-applet-config.json for project gen-lang-client-0252012026
const firebaseConfig = {
  projectId: "gen-lang-client-0252012026",
  appId: "1:392073440321:web:82c80696c69a9015ddaac0",
  apiKey: "AIzaSyDP3ue8Rdw4GvX28QVLQggI_asvQ-Ilw2A",
  authDomain: "gen-lang-client-0252012026.firebaseapp.com",
  databaseURL: "https://gen-lang-client-0252012026-default-rtdb.firebaseio.com",
  firestoreDatabaseId: "ai-studio-portfolio-d4f5cb96-6d77-4ac8-a099-283e9f812285",
  storageBucket: "gen-lang-client-0252012026.firebasestorage.app",
  messagingSenderId: "392073440321",
  oAuthClientId: "392073440321-p8ljvn876vi5ohjkg5jo8e5f9kvc6ut8.apps.googleusercontent.com"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

// Initialize Firestore with configured database ID
export const db = firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== "(default)"
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

// Safe storage & realtime DB access
let storageInstance = null;
try {
  storageInstance = getStorage(app);
} catch (e) {
  console.warn("Firebase Storage fallback:", e?.message);
}
export const storage = storageInstance;

let realtimeDbInstance = null;
try {
  const customRtdbUrl = typeof window !== 'undefined' ? localStorage.getItem('mayankzen_custom_rtdb_url') : null;
  const activeRtdbUrl = customRtdbUrl || firebaseConfig.databaseURL || "https://gen-lang-client-0252012026-default-rtdb.firebaseio.com";
  realtimeDbInstance = getDatabase(app, activeRtdbUrl);
} catch (e) {
  console.warn("Realtime Database fallback:", e?.message);
}
export const realtimeDb = realtimeDbInstance;

// Export utils
export const useAuthState = (callback) => onAuthStateChanged(auth, callback);

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
});

export function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid || null,
      email: auth.currentUser?.email || null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId || null,
      providerInfo: (auth.currentUser?.providerData || []).map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      }))
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Validate connection per skill guideline
async function testFirestoreConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error("Please check your Firebase configuration.");
    }
  }
}
testFirestoreConnection();
