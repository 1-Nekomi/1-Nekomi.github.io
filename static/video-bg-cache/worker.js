const CACHE_NAME = "reimu-played-backgrounds-v1";
const EXPIRY_HEADER = "X-Reimu-Video-Cache-Expires";
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
const MAX_VIDEOS = 4;
const MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

let queue = Promise.resolve();
const pending = new Set();

self.addEventListener("message", (event) => {
  const message = event.data;
  if (message?.type !== "cache-played-background" || typeof message.url !== "string") return;

  let url;
  try {
    url = new URL(message.url);
  } catch {
    return;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  url.hash = "";
  if (pending.has(url.href)) return;

  pending.add(url.href);
  queue = queue.then(() => cacheVideo(url.href)).catch(() => {
    // The player can continue to stream when the CDN or storage is unavailable.
  }).finally(() => {
    pending.delete(url.href);
  });
  event.waitUntil(queue);
});

async function cacheVideo(url) {
  const cache = await caches.open(CACHE_NAME);
  const previous = await cache.match(url);
  if (previous && Number(previous.headers.get(EXPIRY_HEADER)) > Date.now()) return;

  // Fetch a readable, complete response. Native video requests may contain Range.
  const response = await fetch(url, { mode: "cors", credentials: "omit" });
  const contentType = response.headers.get("Content-Type");
  const cacheControl = response.headers.get("Cache-Control")?.toLowerCase() ?? "";
  const serverAge = cacheControl.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)/)?.[1];
  const maxAge = serverAge === undefined
    ? MAX_AGE_SECONDS
    : Math.min(MAX_AGE_SECONDS, Number(serverAge));
  if (
    response.status !== 200 ||
    !contentType?.startsWith("video/") ||
    /(?:^|,)\s*(?:no-store|no-cache)\b/.test(cacheControl) ||
    maxAge <= 0 ||
    Number(response.headers.get("Content-Length")) > MAX_VIDEO_BYTES
  ) {
    await response.body?.cancel();
    return;
  }

  const video = await response.blob();
  if (!video.size || video.size > MAX_VIDEO_BYTES) return;

  await cache.delete(url);
  await cache.put(url, new Response(video, {
    headers: {
      "Content-Type": contentType,
      [EXPIRY_HEADER]: String(Date.now() + maxAge * 1000),
    },
  }));
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_VIDEOS))) {
    await cache.delete(key);
  }
}
