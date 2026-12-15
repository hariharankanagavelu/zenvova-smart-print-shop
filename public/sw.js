const CACHE_NAME = "zenvova-shell-v1";
const STATIC_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/offline.html",
  "/favicon.svg",
  "/favicon-32x32.png",
  "/apple-touch-icon.png",
  "/icon-192x192.png",
  "/icon-512x512.png",
  "/logo-zenvova.svg",
  "/logo-zenvova.png",
];

// Authenticated, payment, OTP, PDF, and API endpoints MUST NEVER be cached.
const SENSITIVE_PATH_PREFIXES = [
  "/orders",
  "/payment",
  "/wallet",
  "/shopkeeper",
  "/student",
  "/pricing",
  "/shop",
  "/convert",
  "/pdf",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // Never intercept cross-origin APIs (Supabase, Razorpay, FastAPI backend on another port)
  if (url.origin !== self.location.origin) return;

  // Never cache authenticated requests or API paths
  if (req.headers.has("authorization")) return;
  if (SENSITIVE_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return;

  // Navigation requests: network-first, fall back safely to /offline.html
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match("/offline.html"))
    );
    return;
  }

  // Static app assets: stale-while-revalidate within same origin
  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/tech/") ||
    url.pathname.startsWith("/screenshots/") ||
    STATIC_ASSETS.includes(url.pathname)
  ) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res && res.ok && res.type === "basic") {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});
