// ============================================================================
// SERVICE-WORKER.JS — Habilita el modo PWA ("agregar a la pantalla de
// inicio"). Estrategia deliberadamente "red primero, caché como respaldo":
// mientras haya conexión, SIEMPRE se pide la versión más nueva a internet
// (nunca sirve algo viejo desde caché por accidente). El caché solo entra
// en juego si el celular está sin conexión. Esto es a propósito: este
// proyecto se actualiza seguido, y un caché "agresivo" terminaría mostrando
// código desactualizado — exactamente el tipo de bug que ya tuvimos una vez.
// ============================================================================

const CACHE_VERSION = "v15-turnos-hibrido-tiendanube";
const CACHE_NAME = `plataforma-cache-${CACHE_VERSION}`;

self.addEventListener("install", () => {
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys().then(keys =>
            Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
        )
    );
    self.clients.claim();
});

self.addEventListener("message", (event) => {
    if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
    if (event.request.method !== "GET") return;
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;

    // Red primero para HTML, JS y CSS. Esto evita que GitHub Pages/PWA sirva
    // una app vieja después de publicar una corrección. Solo usamos caché
    // cuando la red realmente falla.
    event.respondWith(
        fetch(event.request).then(response => {
            if (response && response.ok) {
                const clone = response.clone();
                caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone)).catch(() => {});
            }
            return response;
        }).catch(() => caches.match(event.request))
    );
});
