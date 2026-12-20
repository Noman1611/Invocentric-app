// Shared client listener for the Local USB Mobile Camera Scanner Bridge
import { apiUrl } from './apiConfig';

type ScanCallback = (code: string) => void;
type StatusCallback = (connected: boolean) => void;

const scanListeners = new Set<ScanCallback>();
const statusListeners = new Set<StatusCallback>();

let isConnected = false;
let eventSource: EventSource | null = null;
let reconnectTimer: any = null;
let retryCount = 0;

// Generate or retrieve a persistent, browser-wide unique session ID
let sessionId = typeof window !== 'undefined' ? localStorage.getItem('invocentric_scanner_session') : null;
if (!sessionId && typeof window !== 'undefined') {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()
    : Math.random().toString(36).substring(2, 12).toUpperCase();
  sessionId = 'SESS-' + rand;
  localStorage.setItem('invocentric_scanner_session', sessionId);
}

export function getScannerSessionId(): string {
  return sessionId || 'default';
}

export function registerScanListener(cb: ScanCallback) {
  scanListeners.add(cb);
  return () => {
    scanListeners.delete(cb);
  };
}

export function registerStatusListener(cb: StatusCallback) {
  statusListeners.add(cb);
  cb(isConnected); // immediately trigger current state
  return () => {
    statusListeners.delete(cb);
  };
}

export function initializeUsbScanner() {
  if (typeof window === 'undefined' || eventSource) return;

  // Skip persistent SSE on remote serverless deployments / native Capacitor without local scanner host
  const isCapacitor = Boolean((window as any).Capacitor?.isNativePlatform?.() || window.location.protocol === 'capacitor:');
  const isLocalHost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (isCapacitor || (!isLocalHost && !(window as any).electronAPI?.isElectron)) {
    return;
  }

  function connect() {
    if (eventSource || (typeof navigator !== 'undefined' && !navigator.onLine)) return;

    // Connect to Server-Sent Events endpoint with session ID
    const es = new EventSource(apiUrl(`/api/usb-scanner/events?sessionId=${encodeURIComponent(getScannerSessionId())}`));
    eventSource = es;

    es.onopen = () => {
      retryCount = 0;
    };

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'scan' && data.code) {
          scanListeners.forEach(cb => {
            try { cb(data.code); } catch (e) { console.error(e); }
          });
        } else if (data.type === 'status') {
          isConnected = data.connected;
          statusListeners.forEach(cb => {
            try { cb(isConnected); } catch (e) { console.error(e); }
          });
        }
      } catch (err) {
        console.error('Failed to parse USB scanner SSE event:', err);
      }
    };

    es.onerror = () => {
      const wasConnected = isConnected;
      isConnected = false;
      if (wasConnected) {
        statusListeners.forEach(cb => {
          try { cb(false); } catch (e) { console.error(e); }
        });
      }
      
      try { es.close(); } catch (e) {}
      eventSource = null;

      // Exponential backoff (5s up to 120s) and stop after repeated failures
      retryCount += 1;
      if (retryCount > 8) return;
      const delay = Math.min(5000 * Math.pow(1.5, retryCount), 120000);

      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, delay);
    };
  }

  connect();
}
