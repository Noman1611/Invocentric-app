import firebaseConfig from '../../firebase-applet-config.json';
import { setSecureStorage, getSecureStorage } from './cryptoUtils';
import { saveStoredUserProfile } from './settingsStorage';
import { auth } from '../lib/firebase';

/**
 * Universal Firestore REST Client & Real Data Fallback
 * 
 * When running in native Android WebView or when Firebase Auth client state
 * has permission delays, this module directly queries the Firestore REST API
 * using the user's authenticated ID token or public read permissions,
 * ensuring that 100% of real invoices, customers, items, and settings
 * are hydrated into local offline storage immediately upon login.
 */

function isLikelyCustomSessionJwt(token: string): boolean {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64));
    // Firebase ID tokens always have iss starting with https://securetoken.google.com/
    // Custom backend HMAC session JWTs do not have that issuer.
    if (!payload.iss || !String(payload.iss).startsWith('https://securetoken.google.com/')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function getEffectiveToken(idToken?: string | null): Promise<string | null> {
  if (idToken && !isLikelyCustomSessionJwt(idToken)) return idToken;
  try {
    if (auth.currentUser) {
      const freshToken = await auth.currentUser.getIdToken(false);
      if (freshToken) {
        if (typeof window !== 'undefined') localStorage.setItem('invocentric_id_token', freshToken);
        return freshToken;
      }
    }
  } catch (err) {
    console.warn('[Firestore REST] Could not get fresh token from auth.currentUser:', err);
  }
  if (typeof window !== 'undefined') {
    const stored = localStorage.getItem('invocentric_id_token');
    if (stored && !isLikelyCustomSessionJwt(stored)) return stored;
  }
  return null;
}

function parseFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return val;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) {
    const values = val.arrayValue?.values || [];
    return values.map(parseFirestoreValue);
  }
  if ('mapValue' in val) {
    const fields = val.mapValue?.fields || {};
    const res: Record<string, any> = {};
    for (const k of Object.keys(fields)) {
      res[k] = parseFirestoreValue(fields[k]);
    }
    return res;
  }
  return val;
}

export function parseFirestoreRestDoc(doc: any): any {
  if (!doc || !doc.fields) return null;
  const id = doc.name ? doc.name.split('/').pop() : (doc.id || '');
  const result: Record<string, any> = { id };
  for (const key of Object.keys(doc.fields)) {
    result[key] = parseFirestoreValue(doc.fields[key]);
  }
  if (doc.createTime && !result.created_at) {
    result.created_at = doc.createTime;
  }
  if (doc.updateTime && !result.updated_at) {
    result.updated_at = doc.updateTime;
  }
  return result;
}

/**
 * Fetch documents from a Firestore collection using REST API
 */
export async function fetchCollectionRest(
  collectionName: string,
  userId: string,
  userEmail?: string | null,
  idToken?: string | null
): Promise<any[]> {
  const projectId = firebaseConfig.projectId;
  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
  const apiKey = firebaseConfig.apiKey;

  if (!projectId || !apiKey) {
    console.warn('[Firestore REST] Missing projectId or apiKey in firebaseConfig');
    return [];
  }

  const token = await getEffectiveToken(idToken);
  const cleanEmail = (userEmail || '').trim().toLowerCase();

  const candidateUids = Array.from(new Set([
    userId,
    cleanEmail ? 'user_' + cleanEmail.replace(/[^a-zA-Z0-9]/g, '_') : null,
    cleanEmail ? 'google_' + cleanEmail.replace(/[^a-zA-Z0-9]/g, '_') : null,
  ].filter(Boolean))) as string[];

  // When userId is provided, strictly isolate by user's candidate UIDs.
  // Only query across all users if userId is explicitly omitted/empty (e.g. for platform Admin overview).
  const isGlobalFetch = !userId || userId.trim() === '';

  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const queryUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents:runQuery?key=${apiKey}`;

  const querySingleUid = async (uid?: string): Promise<any[]> => {
    const structuredQuery: any = {
      from: [{ collectionId: collectionName }]
    };
    if (uid) {
      structuredQuery.where = {
        fieldFilter: {
          field: { fieldPath: 'user_id' },
          op: 'EQUAL',
          value: { stringValue: uid }
        }
      };
    }
    try {
      const res = await fetch(queryUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ structuredQuery })
      });
      if (!res.ok) {
        console.warn(`[Firestore REST] Query ${collectionName} failed (HTTP ${res.status})`);
        return [];
      }
      const data = await res.json();
      if (!Array.isArray(data)) return [];
      const items: any[] = [];
      for (const entry of data) {
        if (entry.document) {
          const parsed = parseFirestoreRestDoc(entry.document);
          if (parsed) items.push(parsed);
        }
      }
      return items;
    } catch {
      return [];
    }
  };

  const uidsToQuery = (!isGlobalFetch && candidateUids.length > 0)
    ? candidateUids
    : (userId ? [userId] : []);

  try {
    let items: any[] = [];
    if (isGlobalFetch || uidsToQuery.length === 0) {
      items = await querySingleUid();
    } else {
      const settled = await Promise.allSettled(uidsToQuery.map(uid => querySingleUid(uid)));
      const itemMap = new Map<string, any>();
      for (const res of settled) {
        if (res.status === 'fulfilled' && Array.isArray(res.value)) {
          for (const item of res.value) {
            if (item && item.id && !itemMap.has(item.id)) {
              itemMap.set(item.id, item);
            }
          }
        }
      }
      items = Array.from(itemMap.values());
    }

    console.log(`[Firestore REST] Successfully retrieved ${items.length} ${collectionName} via REST API.`);
    return items;
  } catch (err) {
    console.warn(`[Firestore REST] Error fetching ${collectionName}:`, err);
    return [];
  }
}

async function fallbackListCollection(
  collectionName: string,
  candidateUids: string[],
  token?: string | null,
  isGlobalFetch: boolean = false
): Promise<any[]> {
  const projectId = firebaseConfig.projectId;
  const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
  const apiKey = firebaseConfig.apiKey;

  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const listUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/${collectionName}?pageSize=200&key=${apiKey}`;
  try {
    const res = await fetch(listUrl, { headers });
    if (!res.ok) return [];
    const data = await res.json();
    const documents = data.documents || [];
    const items: any[] = [];
    for (const doc of documents) {
      const parsed = parseFirestoreRestDoc(doc);
      if (parsed) {
        if (isGlobalFetch || candidateUids.includes(parsed.user_id) || !parsed.user_id) {
          items.push(parsed);
        }
      }
    }
    return items;
  } catch {
    return [];
  }
}

// Per-user sync throttle & in-flight deduplication to prevent infinite Firestore read storms
const inFlightSyncs = new Map<string, Promise<{ success: boolean; counts: Record<string, number> }>>();
const lastSyncTimestamp = new Map<string, number>();
const SYNC_COOLDOWN_MS = 15000;

/**
 * Sync all core Firestore collections for the active user into local offline cache.
 * Dispatches UI update events only when actual changes are fetched.
 */
export async function syncAllUserDataFromFirestore(
  userId: string,
  userEmail?: string | null,
  idToken?: string | null,
  force: boolean = false
): Promise<{ success: boolean; counts: Record<string, number> }> {
  if (!userId) return { success: false, counts: {} };
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { success: false, counts: {} };
  }

  const existingFlight = inFlightSyncs.get(userId);
  if (existingFlight) return existingFlight;

  const lastAt = lastSyncTimestamp.get(userId) || 0;
  if (!force && Date.now() - lastAt < SYNC_COOLDOWN_MS) {
    return { success: true, counts: {} };
  }

  const run = async (): Promise<{ success: boolean; counts: Record<string, number> }> => {
    const effectiveToken = await getEffectiveToken(idToken);
    if (!effectiveToken) {
      // No valid Firebase ID token available — avoid futile 403/401 REST spam
      return { success: false, counts: {} };
    }

    lastSyncTimestamp.set(userId, Date.now());
    const cleanEmail = (userEmail || '').trim().toLowerCase();
    const candidateUids = Array.from(new Set([
      userId,
      cleanEmail ? 'user_' + cleanEmail.replace(/[^a-zA-Z0-9]/g, '_') : null,
      cleanEmail ? 'google_' + cleanEmail.replace(/[^a-zA-Z0-9]/g, '_') : null,
    ].filter(Boolean))) as string[];

    const deletions = getSecureStorage(`offline_deletions_${userId}`, []);
    const upserts = getSecureStorage(`offline_upserts_${userId}`, []);

    console.log(`[Firestore REST] Starting fast parallel data sync for user ${userId} (${userEmail || 'unknown'})...`);
    const collections = ['invoices', 'customers', 'items', 'payments', 'daily_book', 'quotations', 'expenses', 'purchases', 'notifications'];
    const counts: Record<string, number> = {};

    await Promise.allSettled(
      collections.map(async (col) => {
        try {
          const items = await fetchCollectionRest(col, userId, userEmail, effectiveToken);
          const existingKey = `offline_${col}_${userId}`;
          const existing = getSecureStorage(existingKey, []);
          const existingArr = Array.isArray(existing) ? existing : [];

          // Strictly keep only records belonging to this user's candidate UIDs
          const validExisting = existingArr.filter((item: any) => {
            if (!item) return false;
            if (!item.user_id) return true;
            return candidateUids.includes(item.user_id);
          });

          const colDelIds = new Set(
            (Array.isArray(deletions) ? deletions : [])
              .filter((d: any) => d && d.collection === col)
              .map((d: any) => (typeof d === 'string' ? d : d.id))
          );
          const colUpsertIds = new Set(
            (Array.isArray(upserts) ? upserts : [])
              .filter((u: any) => u && u.collection === col && u.item?.id)
              .map((u: any) => u.item.id)
          );

          counts[col] = items.length;
          const remoteIds = new Set(items.map((i: any) => i.id));
          const merged = items.filter((i: any) => i && !colDelIds.has(i.id));

          // Only retain local records that are genuinely pending upload
          for (const localItem of validExisting) {
            if (colDelIds.has(localItem.id)) continue;
            const isPending = colUpsertIds.has(localItem.id) || localItem._sync_status === 'saved_locally';
            if (isPending && !remoteIds.has(localItem.id)) {
              if (!merged.find((m: any) => m.id === localItem.id)) {
                merged.push(localItem);
              }
            }
          }

          const prevIds = existingArr.map((x: any) => `${x?.id}:${x?.updated_at || ''}`).join('|');
          const nextIds = merged.map((x: any) => `${x?.id}:${x?.updated_at || ''}`).join('|');

          if (prevIds !== nextIds) {
            setSecureStorage(existingKey, merged);
            window.dispatchEvent(new CustomEvent('invocentric_data_updated', { detail: { collection: col } }));
            window.dispatchEvent(new CustomEvent(`${col}_updated`, { detail: { collection: col } }));
          }
        } catch (e) {
          console.warn(`[Firestore REST] Failed to sync ${col}:`, e);
        }
      })
    );

    // Also sync user profile document and essential business details
    try {
      const projectId = firebaseConfig.projectId;
      const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
      const apiKey = firebaseConfig.apiKey;

      const headers: Record<string, string> = {
        Authorization: `Bearer ${effectiveToken}`
      };

      let parsedUser: any = null;
      const uidsToCheck = [userId, ...candidateUids.filter(u => u !== userId)];

      for (const targetUid of uidsToCheck) {
        try {
          const userDocUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/users/${targetUid}?key=${apiKey}`;
          const userRes = await fetch(userDocUrl, { headers });
          if (userRes.ok) {
            const userDoc = await userRes.json();
            const docData = parseFirestoreRestDoc(userDoc);
            if (docData && (docData.business_name || docData.phone || docData.gstin || docData.owner_name || docData.bank_name || docData.upi_id)) {
              parsedUser = docData;
              break;
            } else if (docData && !parsedUser) {
              parsedUser = docData;
            }
          }
        } catch (_) {}
      }

      if (parsedUser) {
        setSecureStorage(`user_profile_${userId}`, parsedUser);
        saveStoredUserProfile(userId, parsedUser, userEmail);
        window.dispatchEvent(new CustomEvent('invocentric_profile_updated', { detail: parsedUser }));
        console.log(`[Firestore REST] Successfully hydrated business profile for user ${userId}`);
      }
    } catch (userErr) {
      console.warn('[Firestore REST] User profile fetch note:', userErr);
    }

    console.log('[Firestore REST] Full sync complete. Counts:', counts);
    return { success: true, counts };
  };

  const promise = run().finally(() => {
    inFlightSyncs.delete(userId);
  });
  inFlightSyncs.set(userId, promise);
  return promise;
}
