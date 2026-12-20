import { db } from '../lib/firebase';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  serverTimestamp,
  setDoc
} from 'firebase/firestore';
import { sanitizeData } from '../utils/sanitizeUtils';
import { localDbEngine } from './localDbEngine';
import { getSecureStorage, setSecureStorage } from '../utils/cryptoUtils';

export interface DbOperationOptions {
  offlineMode?: boolean;
  userId?: string;
  permanent?: boolean;
}

export function isLocalOnlyMode(options?: DbOperationOptions): boolean {
  if (options?.offlineMode) return true;
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    // Only Desktop Electron application supports dedicated local PC database mode
    const isDesktopApp = Boolean((window as any).electronAPI?.isElectron);
    if (isDesktopApp) {
      if (localStorage.getItem('is_offline_mode') === 'true') return true;
      if (localStorage.getItem('invocentric_storage_mode') === 'local_pc') return true;
    } else {
      // On WebApp and Android, ensure we never stay trapped in local_pc mode
      if (localStorage.getItem('invocentric_storage_mode') === 'local_pc') {
        localStorage.setItem('invocentric_storage_mode', 'cloud');
      }
      if (localStorage.getItem('is_offline_mode') === 'true') {
        localStorage.removeItem('is_offline_mode');
      }
    }
  }
  return false;
}

function toFirestoreTimestamp(val?: any) {
  if (!val) return serverTimestamp();
  if (val instanceof Date) return val;
  if (typeof val === 'string') {
    const d = new Date(val);
    return isNaN(d.getTime()) ? serverTimestamp() : d;
  }
  return serverTimestamp();
}

function notifyLocalChange(collectionName: string, userId: string, recordId?: string) {
  if (typeof window === 'undefined') return;
  try {
    const key = `offline_${collectionName}_${userId}`;
    window.dispatchEvent(new CustomEvent('local_db_updated', { detail: { collection: collectionName } }));
    window.dispatchEvent(new CustomEvent(`${collectionName}_updated`, { detail: { id: recordId, collection: collectionName } }));
    window.dispatchEvent(new CustomEvent('invocentric_data_updated', { detail: { id: recordId, collection: collectionName } }));
    window.dispatchEvent(new StorageEvent('storage', { key }));
  } catch (e) {
    // Non-browser environment or detached window
  }
}

function saveToLocalCache(collectionName: string, userId: string, record: any) {
  if (!userId) return;
  try {
    const cacheKey = `offline_${collectionName}_${userId}`;
    const list = getSecureStorage(cacheKey, []);
    const index = list.findIndex((item: any) => item.id === record.id);
    if (index >= 0) {
      list[index] = { ...list[index], ...record };
    } else {
      list.unshift(record);
    }
    setSecureStorage(cacheKey, list);

    // Also queue into offline_upserts for seamless mergeOfflineQueue support in hooks
    const upsertsKey = `offline_upserts_${userId}`;
    const upserts = getSecureStorage(upsertsKey, []);
    const upIndex = upserts.findIndex((u: any) => u.collection === collectionName && u.item?.id === record.id);
    if (upIndex >= 0) {
      upserts[upIndex] = { collection: collectionName, item: record };
    } else {
      upserts.unshift({ collection: collectionName, item: record });
    }
    setSecureStorage(upsertsKey, upserts);

    // If item was previously queued for deletion, remove it from deletions
    const delKey = `offline_deletions_${userId}`;
    const dels = getSecureStorage(delKey, []);
    const knownPrefixRegex = /^(invoices|customers|items|payments|expenses|purchases|quotations)_/;
    const filteredDels = dels.filter((d: any) => {
      if (d.collection !== collectionName) return true;
      if (collectionName === 'recycle_bin') {
        if (d.id === record.id) return false;
        const matchDel = (d.id || '').match(knownPrefixRegex);
        const matchRec = (record.id || '').match(knownPrefixRegex);
        const prefixDel = matchDel ? matchDel[1] : null;
        const prefixRec = matchRec ? matchRec[1] : null;
        const cleanDel = matchDel ? d.id.slice(matchDel[0].length) : d.id;
        const cleanRec = matchRec ? record.id.slice(matchRec[0].length) : record.id;

        const colDel = d.original_collection || d._original_collection || prefixDel;
        const colRec = record.original_collection || record._original_collection || prefixRec;
        if (colDel && colRec && colDel !== colRec) return true;

        if (cleanDel && cleanDel === cleanRec) return false;
        if (record.original_id && (d.id === record.original_id || cleanDel === record.original_id)) return false;
        if (record._original_id && (d.id === record._original_id || cleanDel === record._original_id)) return false;
        return true;
      }
      return d.id !== record.id;
    });
    setSecureStorage(delKey, filteredDels);

    // Only mirror into global localDbEngine when running on Desktop Electron (prevents duplicate localStorage bloat & cross-user leaks on web/Android)
    if (typeof window !== 'undefined' && Boolean((window as any).electronAPI?.isElectron)) {
      localDbEngine.saveItem(collectionName, record).catch(() => { });
    }

    notifyLocalChange(collectionName, userId, record.id);
  } catch (err) {
    console.warn(`[dbService] Failed to save ${collectionName} to local cache:`, err);
  }
}

function markLocalRecordSynced(collectionName: string, userId: string, recordId: string, writeUpdatedAt: string) {
  if (!userId || !recordId) return;
  try {
    // Only dequeue from offline_upserts if no newer edit happened after this write started
    const upsertsKey = `offline_upserts_${userId}`;
    const freshUpserts = getSecureStorage(upsertsKey, []);
    const filtered = (Array.isArray(freshUpserts) ? freshUpserts : []).filter((u: any) => {
      if (!(u.collection === collectionName && u.item?.id === recordId)) return true;
      const queuedTime = u.item?.updated_at ? new Date(u.item.updated_at).getTime() : 0;
      const writeTime = new Date(writeUpdatedAt).getTime();
      return queuedTime > writeTime;
    });
    setSecureStorage(upsertsKey, filtered, true);

    // Clear _sync_status so deletions from other devices won't resurrect this record
    const cacheKey = `offline_${collectionName}_${userId}`;
    const list = getSecureStorage(cacheKey, []);
    if (Array.isArray(list)) {
      let changed = false;
      const updated = list.map((item: any) => {
        if (item && item.id === recordId && item._sync_status === 'saved_locally') {
          const itemTime = item.updated_at ? new Date(item.updated_at).getTime() : 0;
          if (itemTime <= new Date(writeUpdatedAt).getTime()) {
            changed = true;
            const copy = { ...item };
            delete copy._sync_status;
            return copy;
          }
        }
        return item;
      });
      if (changed) {
        setSecureStorage(cacheKey, updated, true);
      }
    }
  } catch (err) {
    console.warn(`[dbService] Failed to mark ${collectionName}/${recordId} synced:`, err);
  }
}

function removeFromLocalCache(collectionName: string, userId: string, docId: string, permanent: boolean = false, oldRecord?: any) {
  if (!userId) return;
  try {
    const knownPrefixRegex = /^(invoices|customers|items|payments|expenses|purchases|quotations)_/;
    const isDocMatch = (item: any) => {
      if (!item) return false;
      if (item.id === docId) return true;
      if (collectionName === 'recycle_bin') {
        const matchDoc = docId.match(knownPrefixRegex);
        const matchItem = (item.id || '').match(knownPrefixRegex);
        const prefixDoc = matchDoc ? matchDoc[1] : null;
        const prefixItem = matchItem ? matchItem[1] : null;
        const cleanDocId = matchDoc ? docId.slice(matchDoc[0].length) : docId;
        const cleanItemId = matchItem ? (item.id || '').slice(matchItem[0].length) : (item.id || '');

        const colDoc = prefixDoc;
        const colItem = item.original_collection || item._original_collection || prefixItem;
        if (colDoc && colItem && colDoc !== colItem) return false;

        if (cleanDocId && cleanDocId === cleanItemId) return true;
        if (item.original_id === docId || (cleanDocId && item.original_id === cleanDocId)) return true;
        if (item._original_id === docId || (cleanDocId && item._original_id === cleanDocId)) return true;
      }
      return false;
    };

    const cacheKey = `offline_${collectionName}_${userId}`;
    const list = getSecureStorage(cacheKey, []);
    const target = oldRecord || list.find(isDocMatch);
    const remaining = list.filter((item: any) => !isDocMatch(item));
    setSecureStorage(cacheKey, remaining);

    // Remove from offline_upserts
    const upsertsKey = `offline_upserts_${userId}`;
    const upserts = getSecureStorage(upsertsKey, []);
    setSecureStorage(upsertsKey, upserts.filter((u: any) => {
      if (u.collection !== collectionName) return true;
      return !isDocMatch(u.item);
    }));

    // Queue into offline_deletions for cloud sync
    const delKey = `offline_deletions_${userId}`;
    const dels = getSecureStorage(delKey, []);
    const matchDocPrefix = docId.match(knownPrefixRegex);
    const cleanDocId = matchDocPrefix ? docId.slice(matchDocPrefix[0].length) : docId;
    const origCol = target?.original_collection || (matchDocPrefix ? matchDocPrefix[1] : undefined);
    const hasLegacyMatch = Boolean(origCol && (target?.original_id === cleanDocId || matchDocPrefix?.[1] === origCol));
    const idsToQueue = (collectionName === 'recycle_bin' && cleanDocId !== docId && hasLegacyMatch) ? [docId, cleanDocId] : [docId];
    for (const dId of idsToQueue) {
      if (dId && !dels.some((d: any) => d.collection === collectionName && d.id === dId && (!origCol || d.original_collection === origCol))) {
        dels.push({
          collection: collectionName,
          id: dId,
          ...(origCol ? { original_collection: origCol } : {})
        });
      }
    }
    setSecureStorage(delKey, dels);

    // Move to local recycle bin if not permanent
    if (!permanent && collectionName !== 'recycle_bin' && collectionName !== 'notifications') {
      const binDocId = `${collectionName}_${docId}`;
      const recycleItem = {
        id: binDocId,
        original_collection: collectionName,
        original_id: docId,
        item_data: target ? { ...target, id: docId } : { id: docId },
        deleted_at: new Date().toISOString(),
        user_id: userId,
        title: getRecycleTitle(collectionName, target, docId)
      };
      saveToLocalCache('recycle_bin', userId, recycleItem);
    }

    // Mirror delete only on Desktop Electron; pass permanent=true because removeFromLocalCache already manages recycle_bin
    if (typeof window !== 'undefined' && Boolean((window as any).electronAPI?.isElectron)) {
      localDbEngine.deleteItem(collectionName, docId, true).catch(() => { });
    }

    notifyLocalChange(collectionName, userId, docId);
  } catch (err) {
    console.warn(`[dbService] Failed to remove ${collectionName} from local cache:`, err);
  }
}

function getRecycleTitle(collectionName: string, item: any, docId: string): string {
  if (!item) return `${collectionName.slice(0, -1).toUpperCase()} #${docId.slice(0, 8)}`;
  if (collectionName === 'invoices') {
    const num = item.invoice_number || docId.slice(0, 8).toUpperCase();
    const cName = item.customer_name || 'Walk-in Customer';
    const amt = item.total || item.amount || 0;
    return `Invoice #${num} • ${cName} (₹${amt})`;
  }
  if (collectionName === 'customers') {
    return `Customer: ${item.name || item.company_name || 'Unknown Customer'}`;
  }
  if (collectionName === 'items') {
    return `Product: ${item.name || item.title || 'Inventory Item'} (Stock: ${item.stock || 0})`;
  }
  if (collectionName === 'expenses') {
    return `Expense: ${item.title || item.category || 'Expense'} (₹${item.amount || 0})`;
  }
  if (collectionName === 'purchases') {
    return `Purchase: ${item.supplier_name || 'Supplier'} (₹${item.amount || item.total || 0})`;
  }
  if (collectionName === 'payments') {
    return `Payment: ${item.customer_name || 'Customer'} (₹${item.amount || 0})`;
  }
  if (collectionName === 'quotations') {
    return `Quotation: #${item.quotation_number || docId.slice(0, 8)} • ${item.customer_name || 'Client'}`;
  }
  return `${collectionName.toUpperCase()}: ${item.name || item.title || docId.slice(0, 8)}`;
}

async function triggerNotification(
  actionType: 'create' | 'update' | 'delete',
  collectionName: string,
  docId: string | undefined,
  data: any,
  oldData: any,
  options: DbOperationOptions
) {
  const { userId, offlineMode } = options;
  if (!userId || collectionName === 'notifications') return;

  let text = '';
  const merged = { ...oldData, ...data };

  if (actionType === 'create') {
    if (collectionName === 'invoices') {
      text = `Invoice #${merged.invoice_number || 'New'} created for ${merged.customer_name || 'Walk-in Customer'} (Total: ₹${merged.total || merged.amount || 0}).`;
    } else if (collectionName === 'payments') {
      text = `Payment of ₹${merged.amount || 0} received via ${merged.method || 'cash'}.`;
    } else if (collectionName === 'expenses') {
      text = `Expense of ₹${merged.amount || 0} recorded under '${merged.category || 'General'}'.`;
    } else if (collectionName === 'purchases') {
      text = `Purchase of ₹${merged.amount || 0} recorded from ${merged.supplier_name || 'Supplier'}.`;
    } else if (collectionName === 'items') {
      text = `New product '${merged.name}' added to inventory.`;
    } else if (collectionName === 'customers') {
      text = `New customer '${merged.name}' registered.`;
    }
  } else if (actionType === 'update') {
    if (collectionName === 'invoices') {
      if (merged.status !== oldData?.status) {
        text = `Invoice #${merged.invoice_number || docId} status changed to ${String(merged.status).toUpperCase()}.`;
      } else {
        text = `Invoice #${merged.invoice_number || docId} details updated.`;
      }
    } else if (collectionName === 'items') {
      if (merged.stock !== undefined) {
        const threshold = merged.low_stock_threshold !== undefined ? merged.low_stock_threshold : 5;
        if (merged.stock <= threshold) {
          text = `Stock warning: Product '${merged.name}' is low on stock (${merged.stock} remaining).`;
        } else {
          text = `Product '${merged.name}' stock updated to ${merged.stock}.`;
        }
      } else {
        text = `Product '${merged.name}' details updated.`;
      }
    } else if (collectionName === 'users') {
      text = `Profile and business settings updated.`;
    }
  } else if (actionType === 'delete') {
    if (collectionName === 'invoices') {
      text = `Invoice #${oldData?.invoice_number || 'Deleted'} removed from database.`;
    } else if (collectionName === 'customers') {
      text = `Customer '${oldData?.name || 'Deleted'}' removed.`;
    } else if (collectionName === 'items') {
      text = `Product '${oldData?.name || 'Deleted'}' removed from inventory.`;
    } else if (collectionName === 'payments') {
      text = `Payment record of ₹${oldData?.amount || 0} deleted.`;
    } else if (collectionName === 'expenses') {
      text = `Expense record of ₹${oldData?.amount || 0} deleted.`;
    } else if (collectionName === 'purchases') {
      text = `Purchase record of ₹${oldData?.amount || 0} deleted.`;
    }
  }

  if (text) {
    let category = 'other';
    let target_id: string | undefined = docId;
    let target_collection: string | undefined = collectionName;

    if (collectionName === 'invoices') {
      category = 'invoices';
    } else if (collectionName === 'payments') {
      category = 'invoices';
      target_id = merged.invoice_id || docId;
      target_collection = 'invoices';
    } else if (collectionName === 'items') {
      category = 'inventory';
    } else if (collectionName === 'customers') {
      category = 'customers';
    } else if (collectionName === 'expenses') {
      category = 'expenses';
    } else if (collectionName === 'purchases') {
      category = 'expenses';
    } else if (collectionName === 'users') {
      category = 'settings';
    }

    if (actionType === 'delete') {
      target_id = undefined;
      target_collection = undefined;
    }

    try {
      await dbService.add(
        'notifications',
        {
          text,
          read: false,
          category,
          ...(target_id ? { target_id } : {}),
          ...(target_collection ? { target_collection } : {}),
          created_at: new Date().toISOString()
        },
        { userId, offlineMode }
      );
    } catch (e) {
      console.error('Failed to trigger notification:', e);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number = 8000, fallbackMsg: string = 'Operation timed out'): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(fallbackMsg)), ms))
  ]);
}

export async function findLinkedPayments(userId: string, invoiceId: string, isOfflineMode?: boolean): Promise<any[]> {
  const existingPayments: any[] = [];
  if (!userId || !invoiceId) return existingPayments;

  // 1. Check local cache first
  try {
    const cached = getSecureStorage(`offline_payments_${userId}`, []);
    const localMatches = cached.filter((p: any) => p.invoice_id === invoiceId);
    if (localMatches.length > 0) {
      return localMatches;
    }
  } catch (_) { }

  // 2. Query Firestore if online and not local-only with strict timeout
  if (!isOfflineMode && !isLocalOnlyMode() && typeof navigator !== 'undefined' && navigator.onLine) {
    try {
      const q = query(collection(db, 'payments'), where('user_id', '==', userId), where('invoice_id', '==', invoiceId));
      const snap: any = await withTimeout(getDocs(q), 2000, 'Linked payments query timed out');
      if (snap && typeof snap.forEach === 'function') {
        snap.forEach((d: any) => existingPayments.push({ id: d.id, ...d.data() }));
      }
    } catch (e) {
      console.warn("Failed to fetch linked payments from Firestore:", e);
    }
  }
  return existingPayments;
}

export const dbService = {
  async add(collectionName: string, data: any, options: DbOperationOptions): Promise<{ id: string }> {
    data = sanitizeData(data);
    const { userId } = options;
    if (!userId) throw new Error("User ID is required for database operations");

    const nowIso = new Date().toISOString();
    const docId = data.id || `${collectionName.slice(0, 3)}_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    const localRecord = {
      ...data,
      id: docId,
      user_id: userId,
      created_at: data.created_at || nowIso,
      updated_at: nowIso,
      _sync_status: 'saved_locally'
    };

    // 1. ALWAYS SAVE TO LOCAL CACHE FIRST (Zero Data Loss Guarantee)
    saveToLocalCache(collectionName, userId, localRecord);

    if (collectionName !== 'notifications') {
      triggerNotification('create', collectionName, docId, data, null, options).catch(console.error);
    }

    // 2. Non-blocking cloud synchronization (optimistic local-first speed: returns <5ms without button freezes)
    if (!isLocalOnlyMode(options) && typeof navigator !== 'undefined' && navigator.onLine) {
      (async () => {
        try {
          const payload = {
            ...data,
            id: docId,
            user_id: userId,
            created_at: toFirestoreTimestamp(data.created_at),
            updated_at: serverTimestamp()
          };
          await withTimeout(setDoc(doc(db, collectionName, docId), payload, { merge: true }), 10000, 'Cloud write timeout');

          // Cloud write succeeded: safely dequeue & clear _sync_status
          markLocalRecordSynced(collectionName, userId, docId, nowIso);
        } catch (cloudErr: any) {
          console.warn(`[dbService] Cloud write deferred for ${collectionName}/${docId} (${cloudErr?.message || cloudErr}). Saved locally in offline queue.`);
        }
      })();
    }

    return { id: docId };
  },

  async update(collectionName: string, docId: string, data: any, options: DbOperationOptions): Promise<{ id: string }> {
    data = sanitizeData(data);
    const { userId } = options;
    if (!userId) throw new Error("User ID is required for database operations");

    const nowIso = new Date().toISOString();

    let oldDoc: any = null;
    try {
      const cached = getSecureStorage(`offline_${collectionName}_${userId}`, []);
      oldDoc = cached.find((item: any) => item.id === docId);
    } catch (_) { }

    const updatedRecord = {
      ...(oldDoc || {}),
      ...data,
      id: docId,
      user_id: userId,
      updated_at: nowIso
    };

    // 1. ALWAYS UPDATE LOCAL CACHE FIRST
    saveToLocalCache(collectionName, userId, updatedRecord);

    if (collectionName !== 'notifications') {
      triggerNotification('update', collectionName, docId, data, oldDoc, options).catch(console.error);
    }

    // 2. Non-blocking cloud update (optimistic local-first speed)
    if (!isLocalOnlyMode(options) && typeof navigator !== 'undefined' && navigator.onLine) {
      (async () => {
        try {
          const docRef = doc(db, collectionName, docId);
          const payload = {
            ...data,
            user_id: userId,
            updated_at: serverTimestamp()
          };
          await withTimeout(setDoc(docRef, payload, { merge: true }), 10000, 'Cloud update timeout');

          // Dequeue from offline upserts & clear _sync_status safely
          markLocalRecordSynced(collectionName, userId, docId, nowIso);
        } catch (cloudErr: any) {
          console.warn(`[dbService] Cloud update deferred for ${collectionName}/${docId} (${cloudErr?.message || cloudErr}). Saved locally in offline queue.`);
        }
      })();
    }

    return { id: docId };
  },

  async delete(collectionName: string, docId: string, options: DbOperationOptions): Promise<void> {
    const { userId } = options;
    if (!userId) return;

    let oldDoc: any = null;
    try {
      const cached = getSecureStorage(`offline_${collectionName}_${userId}`, []);
      oldDoc = cached.find((item: any) => item.id === docId);
    } catch (_) { }

    if (collectionName === 'invoices' && userId) {
      try {
        const linked = await findLinkedPayments(userId, docId, options.offlineMode);
        if (linked.length > 0) {
          oldDoc = { ...oldDoc, linked_payments: linked };
        }
      } catch (err) {
        console.warn("Could not fetch linked payments for invoice recycle bin", err);
      }
    }

    // 1. ALWAYS REMOVE FROM LOCAL CACHE FIRST
    removeFromLocalCache(collectionName, userId, docId, options.permanent, oldDoc);

    if (collectionName !== 'notifications') {
      triggerNotification('delete', collectionName, docId, null, oldDoc, options).catch(console.error);
    }

    // 2. Non-blocking cloud delete
    if (!isLocalOnlyMode(options) && typeof navigator !== 'undefined' && navigator.onLine) {
      (async () => {
        try {
          const docRef = doc(db, collectionName, docId);

          // Move to Recycle Bin if NOT permanent
          if (collectionName !== 'recycle_bin' && collectionName !== 'notifications' && !options.permanent) {
            const binDocId = `${collectionName}_${docId}`;
            const recycleItem = {
              id: binDocId,
              original_collection: collectionName,
              original_id: docId,
              item_data: oldDoc ? { ...oldDoc, id: docId } : { id: docId },
              deleted_at: new Date().toISOString(),
              user_id: userId,
              title: getRecycleTitle(collectionName, oldDoc, docId)
            };

            await withTimeout(setDoc(doc(db, 'recycle_bin', binDocId), {
              ...recycleItem,
              created_at: serverTimestamp()
            }), 10000, 'Cloud recycle-bin write timeout');
          }

          await withTimeout(deleteDoc(docRef), 10000, 'Cloud delete timeout');

          if (collectionName === 'recycle_bin') {
            const knownPrefixRegex = /^(invoices|customers|items|expenses|purchases|quotations|daily_books|recycle_bin)_/;
            const matchPrefix = docId.match(knownPrefixRegex);
            const cleanDocId = matchPrefix ? docId.slice(matchPrefix[0].length) : docId;
            if (cleanDocId !== docId) {
              try { await deleteDoc(doc(db, 'recycle_bin', cleanDocId)); } catch (_) { }
            }
          }

          // For non-recycle_bin collections, remove from deletions queue if cloud delete succeeded
          if (collectionName !== 'recycle_bin') {
            const delKey = `offline_deletions_${userId}`;
            const freshDels = getSecureStorage(delKey, []);
            setSecureStorage(delKey, freshDels.filter((d: any) => !(d.collection === collectionName && d.id === docId)));
          }
        } catch (cloudErr: any) {
          console.warn(`[dbService] Cloud delete deferred for ${collectionName}/${docId} (${cloudErr?.message || cloudErr}).`);
        }
      })();
    }
  },

  async restore(recycleBinDocId: string, options: DbOperationOptions): Promise<void> {
    const { userId } = options;
    if (!userId) return;

    let recycleDoc: any = null;
    // Check local cache first
    try {
      const cached = getSecureStorage(`offline_recycle_bin_${userId}`, []);
      recycleDoc = cached.find((r: any) => r.id === recycleBinDocId);
    } catch (_) { }

    // Check cloud if not in local and not local-only
    if (!recycleDoc && !isLocalOnlyMode(options) && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const binRef = doc(db, 'recycle_bin', recycleBinDocId);
        const binSnap = await getDoc(binRef);
        if (binSnap.exists()) recycleDoc = binSnap.data();
      } catch (_) { }
    }

    if (!recycleDoc) return;
    const { original_collection, original_id, item_data } = recycleDoc;
    if (!original_collection || !item_data) return;

    const targetDocId = original_id || item_data.id || recycleBinDocId.replace(`${original_collection}_`, '');
    const restoredItem = {
      ...item_data,
      id: targetDocId,
      user_id: userId,
      updated_at: new Date().toISOString()
    };
    delete (restoredItem as any).deleted_at;
    delete (restoredItem as any).is_deleted;

    // 1. Restore to local cache
    saveToLocalCache(original_collection, userId, restoredItem);
    // 2. Remove from recycle bin
    removeFromLocalCache('recycle_bin', userId, recycleBinDocId, true);

    // 3. Clear any queued upserts or deletions for this recycle-bin document
    const upsertsKey = `offline_upserts_${userId}`;
    const currentUpserts = getSecureStorage(upsertsKey, []);
    setSecureStorage(upsertsKey, currentUpserts.filter((u: any) => !(u.collection === 'recycle_bin' && u.item?.id === recycleBinDocId)));

    // 4. Sync to Firestore if online and not local-only
    if (!isLocalOnlyMode(options) && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        await setDoc(doc(db, original_collection, targetDocId), {
          ...restoredItem,
          created_at: toFirestoreTimestamp(restoredItem.created_at),
          updated_at: serverTimestamp()
        }, { merge: true });

        if (original_collection === 'invoices' && item_data.linked_payments && Array.isArray(item_data.linked_payments)) {
          for (const p of item_data.linked_payments) {
            if (p.id) {
              const restoredP = {
                ...p,
                user_id: userId,
                invoice_id: targetDocId,
                created_at: toFirestoreTimestamp(p.created_at),
                updated_at: serverTimestamp()
              };
              delete (restoredP as any).deleted_at;
              delete (restoredP as any).is_deleted;
              await setDoc(doc(db, 'payments', p.id), restoredP, { merge: true });
            }
          }
        }

        await deleteDoc(doc(db, 'recycle_bin', recycleBinDocId));

        // Clear recycle_bin deletion queue entry after confirmed cloud deletion
        const delKey = `offline_deletions_${userId}`;
        const freshDels = getSecureStorage(delKey, []);
        setSecureStorage(delKey, (Array.isArray(freshDels) ? freshDels : []).filter((d: any) => !(d.collection === 'recycle_bin' && d.id === recycleBinDocId)), true);
      } catch (cloudErr) {
        console.warn("Could not sync restored item to cloud:", cloudErr);
      }
    }
  },

  async emptyRecycleBin(options: DbOperationOptions): Promise<void> {
    const { userId } = options;
    if (!userId) return;

    // 1. Clear local recycle bin storage
    setSecureStorage(`offline_recycle_bin_${userId}`, []);

    // 2. Clear queued recycle-bin upserts and deletions to avoid resurrecting deleted items
    const upsertsKey = `offline_upserts_${userId}`;
    const freshUpserts = getSecureStorage(upsertsKey, []);
    setSecureStorage(upsertsKey, freshUpserts.filter((u: any) => u.collection !== 'recycle_bin'));

    const delKey = `offline_deletions_${userId}`;
    const freshDels = getSecureStorage(delKey, []);
    setSecureStorage(delKey, freshDels.filter((d: any) => d.collection !== 'recycle_bin'));

    notifyLocalChange('recycle_bin', userId);

    // 3. If online and not local-only, empty cloud recycle bin
    if (!isLocalOnlyMode(options) && typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const q = query(collection(db, 'recycle_bin'), where('user_id', '==', userId));
        const snap = await getDocs(q);
        const batchDeletes = snap.docs.map(d => deleteDoc(d.ref));
        await Promise.all(batchDeletes);
      } catch (cloudErr) {
        console.warn("Could not empty cloud recycle bin:", cloudErr);
      }
    }
  },

  async syncOfflineData(userId: string): Promise<{ success: boolean; processed: number; error?: any }> {
    // Block cloud sync if local-only mode is selected or user is offline
    if (!userId || isLocalOnlyMode() || typeof navigator === 'undefined' || !navigator.onLine) {
      return { success: true, processed: 0 };
    }

    let processedCount = 0;
    try {
      const upsertsKey = `offline_upserts_${userId}`;
      const upserts = getSecureStorage(upsertsKey, []);
      const syncedUpsertKeys = new Set<string>();
      const collectionsUpdated = new Set<string>();

      for (const entry of upserts) {
        if (!entry.collection || !entry.item || !entry.item.id) continue;
        try {
          const docRef = doc(db, entry.collection, entry.item.id);
          const cleanItem = {
            ...entry.item,
            user_id: userId,
            created_at: toFirestoreTimestamp(entry.item.created_at),
            updated_at: serverTimestamp()
          };
          delete cleanItem._sync_status;
          delete cleanItem._local_only;

          await withTimeout(setDoc(docRef, cleanItem, { merge: true }), 8000, 'Offline sync write timeout');
          syncedUpsertKeys.add(`${entry.collection}::${entry.item.id}`);
          collectionsUpdated.add(entry.collection);
          processedCount++;
        } catch (err: any) {
          console.warn(`[syncOfflineData] Failed to sync ${entry.collection}/${entry.item.id}:`, err?.message);
        }
      }

      // Re-read fresh queue from storage so items added concurrently during awaits are NOT overwritten
      if (syncedUpsertKeys.size > 0) {
        const latestUpserts = getSecureStorage(upsertsKey, []);
        const remainingUpserts = latestUpserts.filter(
          (u: any) => !syncedUpsertKeys.has(`${u.collection}::${u.item?.id}`)
        );
        setSecureStorage(upsertsKey, remainingUpserts, true);

        // Clear _sync_status on synced records inside collection caches
        collectionsUpdated.forEach((col) => {
          const cacheKey = `offline_${col}_${userId}`;
          const list = getSecureStorage(cacheKey, []);
          if (!Array.isArray(list)) return;
          let changed = false;
          const updated = list.map((item: any) => {
            if (item && syncedUpsertKeys.has(`${col}::${item.id}`) && item._sync_status === 'saved_locally') {
              changed = true;
              const copy = { ...item };
              delete copy._sync_status;
              return copy;
            }
            return item;
          });
          if (changed) setSecureStorage(cacheKey, updated, true);
        });
      }

      const delKey = `offline_deletions_${userId}`;
      const dels = getSecureStorage(delKey, []);
      const syncedDelKeys = new Set<string>();

      for (const entry of dels) {
        if (!entry.collection || !entry.id) continue;
        try {
          await withTimeout(deleteDoc(doc(db, entry.collection, entry.id)), 8000, 'Offline sync delete timeout');
          syncedDelKeys.add(`${entry.collection}_${entry.id}`);
          processedCount++;
        } catch (err: any) {
          console.warn(`[syncOfflineData] Failed to delete ${entry.collection}/${entry.id}:`, err?.message);
        }
      }

      // Re-read fresh deletions queue to preserve concurrent additions
      if (syncedDelKeys.size > 0) {
        const latestDels = getSecureStorage(delKey, []);
        const remainingDels = latestDels.filter(
          (d: any) => !syncedDelKeys.has(`${d.collection}_${d.id}`)
        );
        setSecureStorage(delKey, remainingDels);
      }

      return { success: true, processed: processedCount };
    } catch (e) {
      console.error("[syncOfflineData] Sync error:", e);
      return { success: false, processed: processedCount, error: e };
    }
  }
};
