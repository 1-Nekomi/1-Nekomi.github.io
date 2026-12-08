interface VideoBgAv1Meta {
  width: number;
  height: number;
  framerate: number;
  bitrate: number;
  codecs: string;
}

interface VideoBgItem {
  id: string;
  name: string;
  poster: string;
  h264: string;
  av1: string;
  position: string;
  mobilePosition: string;
  av1Meta: VideoBgAv1Meta;
}

interface VideoBgConfig {
  enable: boolean;
  random: boolean;
  randomOnNavigate?: boolean;
  default: string | number;
  disableOnMobile: boolean;
  controls: boolean;
  stallFallbackMs: number;
  minStartBufferSec?: number;
  resumeBufferSec?: number;
  preloadAll?: boolean;
  preloadDisableOnMobile?: boolean;
  cacheWorkerUrl?: string;
  transitionMs?: number;
  items: VideoBgItem[];
}

type CodecKind = "av1" | "h264";
type VisualState = "poster" | "buffering" | "playing" | "paused";
type SlotStatus = "idle" | "resolving" | "loading" | "warm" | "ready" | "error";
type PosterStatus = "idle" | "loading" | "loaded" | "error";
type SlotErrorReason = "media-error" | "decode-stall" | "network-timeout";

const MEDIA_NETWORK_NO_PROGRESS_TIMEOUT_MS = 25_000;
const MEDIA_DECODE_STALL_TIMEOUT_MS = 8_000;
const MEDIA_PRELOAD_IDLE_GRACE_MS = 1_200;
const MEDIA_PRELOAD_NO_PROGRESS_GRACE_MS = 3_000;
const BG_TIMEOUT_RETRY_COOLDOWN_MS = 30_000;
const SWITCH_RESUME_BUFFER_SEC = 1;
const BUFFER_EDGE_TOLERANCE_SEC = 0.05;
const MAX_POSTER_RETRIES = 3;
const PLAYED_VIDEO_CACHE_NAME = "reimu-played-backgrounds-v1";
const PLAYED_VIDEO_EXPIRY_HEADER = "X-Reimu-Video-Cache-Expires";

interface SourceCandidate {
  codec: CodecKind;
  url: string;
}

interface BufferInfo {
  ahead: number;
  bufferedEnd: number;
  duration: number;
  full: boolean;
  fallbackTime: number | null;
  pct: number;
}

interface VideoSlot {
  index: number;
  item: VideoBgItem;
  posterImg: HTMLImageElement;
  posterStatus: PosterStatus;
  posterRetryCount: number;
  posterRetryTimer: number | null;
  video: HTMLVideoElement;
  candidates: SourceCandidate[];
  candidateIdx: number;
  codec: CodecKind | "poster";
  status: SlotStatus;
  lastBufferedEnd: number;
  lastBufferGrowAt: number;
  fillRate: number;
  canPlayThrough: boolean;
  hasPlayedOnce: boolean;
  stallCount: number;
  lastKnownTime: number;
  loadToken: number;
  preloadRetryAfter: number;
  networkRetryCount: number;
  cachedMediaUrl?: string;
}

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
  addEventListener?: (type: string, listener: () => void) => void;
}

declare global {
  interface Window {
    __VIDEO_BG_CONFIG__?: VideoBgConfig;
    __VIDEO_BG_INIT_INDEX__?: number;
    __videoBgController?: VideoBackgroundController;
    __bootVideoBackground?: () => void;
  }
}

const I18N_LABELS: Record<
  string,
  { pause: string; play: string; next: string; buffering: string }
> = {
  "zh-cn": {
    pause: "暂停动态背景",
    play: "播放动态背景",
    next: "切换背景",
    buffering: "背景缓冲中",
  },
  "zh-tw": {
    pause: "暫停動態背景",
    play: "播放動態背景",
    next: "切換背景",
    buffering: "背景緩衝中",
  },
  ja: {
    pause: "動画背景を一時停止",
    play: "動画背景を再生",
    next: "背景を切り替え",
    buffering: "読み込み中",
  },
  en: {
    pause: "Pause background video",
    play: "Play background video",
    next: "Switch background",
    buffering: "Buffering background",
  },
};

function getLabels() {
  const lang = (document.documentElement.lang || "zh-CN").toLowerCase();
  if (I18N_LABELS[lang]) return I18N_LABELS[lang];
  const short = lang.split("-")[0];
  if (short === "zh") return I18N_LABELS["zh-cn"];
  return I18N_LABELS[short] || I18N_LABELS.en;
}

function normalizeRouteKey(pathname: string, search: string): string {
  let path = pathname || "/";
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep raw pathname if percent-encoding is malformed
  }
  path = path.replace(/\/index\.html$/i, "/");
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  return `${path}${search || ""}`;
}

function getConnection(): NetworkInformationLike | undefined {
  const nav = navigator as Navigator & {
    connection?: NetworkInformationLike;
    mozConnection?: NetworkInformationLike;
    webkitConnection?: NetworkInformationLike;
  };
  return nav.connection || nav.mozConnection || nav.webkitConnection;
}

function createPoolPosterElement(item: VideoBgItem): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "video-bg-poster";
  img.dataset.videoId = item.id;
  img.alt = "";
  img.decoding = "async";
  return img;
}

function buildPosterUrl(url: string, retryCount: number): string {
  if (retryCount <= 0) return url;
  try {
    const parsed = new URL(url, window.location.href);
    parsed.searchParams.set("retry", String(retryCount));
    return parsed.toString();
  } catch {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}retry=${retryCount}`;
  }
}

function createPoolVideoElement(item: VideoBgItem): HTMLVideoElement {
  const v = document.createElement("video");
  v.className = "video-bg-player";
  v.dataset.videoId = item.id;
  v.muted = true;
  v.loop = true;
  v.playsInline = true;
  v.preload = "auto";
  v.setAttribute("muted", "");
  v.setAttribute("loop", "");
  v.setAttribute("playsinline", "");
  v.setAttribute("webkit-playsinline", "true");
  v.setAttribute("x5-playsinline", "true");
  v.setAttribute("x5-video-player-type", "h5");
  v.setAttribute("disablepictureinpicture", "");
  v.setAttribute("disableremoteplayback", "");
  return v;
}

class PlayedVideoCache {
  private registration?: Promise<ServiceWorkerRegistration>;
  private requested = new Set<string>();

  constructor(private workerUrl: string) {}

  async read(candidates: readonly SourceCandidate[]) {
    try {
      for (const [index, { url }] of candidates.entries()) {
        const response = await caches.match(url, { cacheName: PLAYED_VIDEO_CACHE_NAME });
        if (response && Number(response.headers.get(PLAYED_VIDEO_EXPIRY_HEADER)) > Date.now()) {
          return { index, data: await response.blob() };
        }
      }
    } catch {
      // Keep using the original video URL if site storage is unavailable.
    }
  }

  remember(url: string): void {
    if (this.requested.has(url)) return;
    this.requested.add(url);
    this.registration ??= navigator.serviceWorker.register(this.workerUrl);
    void this.registration.then((registration) => {
      const worker = registration.active ?? registration.installing ?? registration.waiting;
      if (!worker) return;

      const send = () => {
        if (worker.state === "activated") {
          worker.postMessage({ type: "cache-played-background", url });
        } else if (worker.state !== "redundant") {
          return;
        }
        worker.removeEventListener("statechange", send);
      };
      worker.addEventListener("statechange", send);
      send();
    }).catch(() => {
      // A registration failure only disables caching for the current visit.
    });
  }

  discard(url: string): void {
    void caches.open(PLAYED_VIDEO_CACHE_NAME).then((cache) => cache.delete(url)).catch(() => {});
  }
}

class VideoBackgroundController {
  private config: VideoBgConfig;
  private header: HTMLElement;
  private container: HTMLElement;
  private posterLeavingImg: HTMLImageElement | null;
  private controlsEl: HTMLElement | null;
  private toggleBtn: HTMLButtonElement | null;
  private nextBtn: HTMLButtonElement | null;

  private slots: VideoSlot[] = [];
  private currentIndex = 0;
  private activationToken = 0;
  private visualState: VisualState = "poster";

  private transitionMs = 750;
  private transitionToken = 0;
  private leavingEl: HTMLElement | null = null;
  private leavingVideo: HTMLVideoElement | null = null;
  private leavingTimer: number | null = null;
  private leavingRaf: number | null = null;
  private leavingEndCleanup: (() => void) | null = null;
  private onNextVideoReveal: (() => void) | null = null;

  private isManuallyPaused = false;
  private isHiddenByCustomBanner = false;
  private isTabHidden = document.hidden;
  private isOutOfView = false;
  private isHoldingForBuffer = false;
  private preserveVideoDuringHold = false;
  private holdStartedAt = 0;
  private decodeWaitStartedAt = 0;
  private bufferTargetCap = Infinity;
  private lastRouteKey = "";

  private av1DisabledForSession = false;
  private av1VerifiedForSession = false;
  private forcedCodec: CodecKind | null = null;
  private av1SupportCache = new Map<string, boolean>();
  private playedVideoCache?: PlayedVideoCache;

  private stallTimer: number | null = null;
  private bufferPollTimer: number | null = null;
  private preloadTimer: number | null = null;
  private watchdogTimer: number | null = null;

  private mobileMq: MediaQueryList;
  private reducedMotionMq: MediaQueryList;

  constructor(
    config: VideoBgConfig,
    header: HTMLElement,
    container: HTMLElement,
    posterImg: HTMLImageElement,
    initialVideo: HTMLVideoElement,
  ) {
    this.config = config;
    if (
      config.cacheWorkerUrl &&
      window.isSecureContext &&
      "caches" in window &&
      "serviceWorker" in navigator
    ) {
      this.playedVideoCache = new PlayedVideoCache(config.cacheWorkerUrl);
    }
    this.header = header;
    this.container = container;
    this.posterLeavingImg = document.getElementById(
      "video-bg-poster-leaving",
    ) as HTMLImageElement | null;
    this.controlsEl = document.getElementById("video-bg-controls");
    this.toggleBtn = document.getElementById(
      "video-bg-toggle",
    ) as HTMLButtonElement | null;
    this.nextBtn = document.getElementById(
      "video-bg-next",
    ) as HTMLButtonElement | null;
    this.mobileMq = window.matchMedia("(max-width: 767px)");
    this.reducedMotionMq = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    );

    const rawTransitionMs = this.config.transitionMs;
    this.transitionMs =
      typeof rawTransitionMs === "number" && Number.isFinite(rawTransitionMs)
        ? Math.max(0, Math.min(3000, Math.round(rawTransitionMs)))
        : 750;
    this.container.style.setProperty(
      "--video-bg-transition",
      `${this.transitionMs}ms`,
    );

    this.currentIndex = this.resolveInitialIndex();
    this.initSlotPool(initialVideo, posterImg);
    this.bindGlobalEvents();
    this.syncPageBannerState(true);
  }

  private get activeSlot(): VideoSlot {
    return this.slots[this.currentIndex] || this.slots[0];
  }

  private get posterImg(): HTMLImageElement {
    return this.activeSlot.posterImg;
  }

  private resolveInitialIndex(): number {
    const items = this.config.items;
    if (
      typeof window.__VIDEO_BG_INIT_INDEX__ === "number" &&
      window.__VIDEO_BG_INIT_INDEX__ >= 0 &&
      window.__VIDEO_BG_INIT_INDEX__ < items.length
    ) {
      return window.__VIDEO_BG_INIT_INDEX__;
    }
    let shouldRandomInit = Boolean(this.config.random);
    if (
      !shouldRandomInit &&
      this.config.randomOnNavigate !== false &&
      document.referrer
    ) {
      try {
        const refUrl = new URL(document.referrer);
        if (
          refUrl.origin === window.location.origin &&
          normalizeRouteKey(refUrl.pathname, refUrl.search) !==
            this.getCurrentRouteKey()
        ) {
          shouldRandomInit = true;
        }
      } catch {
        // Ignore invalid referrer URL
      }
    }
    if (shouldRandomInit && items.length > 1) {
      let lastId: string | null = null;
      try {
        lastId = sessionStorage.getItem("reimu_video_bg_last_id");
      } catch {
        // Storage may be unavailable.
      }
      const indices = items.map((_, index) => index);
      const eligible = indices.filter((index) => items[index].id !== lastId);
      const pool = eligible.length ? eligible : indices;
      return pool[Math.floor(Math.random() * pool.length)];
    }
    if (this.config.default !== undefined && this.config.default !== "") {
      const key = String(this.config.default);
      const found = items.findIndex(
        (it, idx) => String(it.id) === key || String(idx) === key,
      );
      if (found >= 0) return found;
    }
    return 0;
  }

  private initSlotPool(
    initialVideo: HTMLVideoElement,
    initialPosterImg: HTMLImageElement,
  ): void {
    const scrim = this.container.querySelector(".video-bg-scrim");
    const posterAnchor = this.posterLeavingImg || scrim;
    this.slots = this.config.items.map((item, index) => {
      let posterImg: HTMLImageElement;
      if (index === this.currentIndex) {
        posterImg = initialPosterImg;
        posterImg.dataset.videoId = item.id;
        posterImg.classList.add("is-active-poster");
      } else {
        posterImg = createPoolPosterElement(item);
        if (posterAnchor) {
          this.container.insertBefore(posterImg, posterAnchor);
        } else {
          this.container.appendChild(posterImg);
        }
      }

      let video: HTMLVideoElement;
      if (index === this.currentIndex) {
        video = initialVideo;
        video.dataset.videoId = item.id;
        video.classList.add("is-active-player");
      } else {
        video = createPoolVideoElement(item);
        if (scrim) {
          this.container.insertBefore(video, scrim);
        } else {
          this.container.appendChild(video);
        }
      }

      const pos = item.position || "50% 45%";
      const mobilePos = item.mobilePosition || pos;
      posterImg.style.setProperty("--slot-pos", pos);
      posterImg.style.setProperty("--slot-pos-mobile", mobilePos);
      video.style.setProperty("--slot-pos", pos);
      video.style.setProperty("--slot-pos-mobile", mobilePos);

      let posterStatus: PosterStatus = "idle";
      if (item.poster && index === this.currentIndex && posterImg.getAttribute("src")) {
        if (posterImg.complete) {
          posterStatus = posterImg.naturalWidth > 0 ? "loaded" : "error";
        } else {
          posterStatus = "loading";
        }
      }

      const slot: VideoSlot = {
        index,
        item,
        posterImg,
        posterStatus,
        posterRetryCount: 0,
        posterRetryTimer: null,
        video,
        candidates: [],
        candidateIdx: 0,
        codec: "poster",
        status: "idle",
        lastBufferedEnd: 0,
        lastBufferGrowAt: 0,
        fillRate: 0,
        canPlayThrough: false,
        hasPlayedOnce: false,
        stallCount: 0,
        lastKnownTime: 0,
        loadToken: 0,
        preloadRetryAfter: 0,
        networkRetryCount: 0,
      };

      this.bindPosterEvents(slot);
      this.bindSlotEvents(slot);
      return slot;
    });
    this.updatePreloadAttribute();
  }

  private isMobileDevice(): boolean {
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    const narrow = this.mobileMq.matches;
    return narrow || (coarse && Math.min(screen.width, screen.height) < 768);
  }

  private isDisabledOnCurrentDevice(): boolean {
    return Boolean(this.config.disableOnMobile && this.isMobileDevice());
  }

  private shouldLimitPreloading(): boolean {
    if (this.reducedMotionMq.matches) return true;
    const conn = getConnection();
    if (!conn) return false;
    if (conn.saveData) return true;
    if (conn.effectiveType === "slow-2g" || conn.effectiveType === "2g") {
      return true;
    }
    return false;
  }

  private canPlayNow(): boolean {
    return (
      !this.isManuallyPaused &&
      !this.isHiddenByCustomBanner &&
      !this.isTabHidden &&
      !this.isOutOfView &&
      !this.isDisabledOnCurrentDevice()
    );
  }

  private canBackgroundPreload(): boolean {
    if (this.config.preloadAll === false || this.slots.length <= 1) {
      return false;
    }
    if (this.isDisabledOnCurrentDevice()) return false;
    if (this.config.preloadDisableOnMobile && this.isMobileDevice()) {
      return false;
    }
    if (
      this.isHiddenByCustomBanner ||
      this.isManuallyPaused ||
      this.isTabHidden
    ) {
      return false;
    }
    if (this.shouldLimitPreloading()) return false;
    return true;
  }

  private hasDecodedFrame(video: HTMLVideoElement): boolean {
    return (
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    );
  }

  private isSlotPosterLoaded(slot: VideoSlot | undefined): boolean {
    if (!slot || !slot.item.poster) return false;
    return (
      slot.posterStatus === "loaded" ||
      (slot.posterImg.complete && slot.posterImg.naturalWidth > 0)
    );
  }

  private clearPosterRetryTimer(slot: VideoSlot): void {
    if (slot.posterRetryTimer !== null) {
      window.clearTimeout(slot.posterRetryTimer);
      slot.posterRetryTimer = null;
    }
  }

  private ensureSlotPosterLoaded(slot: VideoSlot, highPriority: boolean): void {
    if (!slot.item.poster) return;
    if (this.isSlotPosterLoaded(slot)) {
      slot.posterStatus = "loaded";
      return;
    }

    const imgWithPriority = slot.posterImg as HTMLImageElement & {
      fetchPriority?: string;
    };
    if (slot.posterStatus === "loading") {
      if (highPriority) {
        imgWithPriority.fetchPriority = "high";
      }
      return;
    }

    if (slot.posterStatus === "error") {
      if (highPriority) {
        slot.posterRetryCount += 1;
      } else if (slot.posterRetryCount >= MAX_POSTER_RETRIES) {
        return;
      }
    }

    this.clearPosterRetryTimer(slot);
    slot.posterStatus = "loading";
    imgWithPriority.fetchPriority = highPriority ? "high" : "low";
    slot.posterImg.src = buildPosterUrl(slot.item.poster, slot.posterRetryCount);
  }

  private bindPosterEvents(slot: VideoSlot): void {
    const img = slot.posterImg;
    img.addEventListener("load", () => {
      if (img.naturalWidth <= 0) return;
      this.clearPosterRetryTimer(slot);
      slot.posterStatus = "loaded";
      slot.posterRetryCount = 0;
      if (slot.index === this.currentIndex) {
        if (!this.isHiddenByCustomBanner && window.generateSchemeHandler) {
          window.bannerElement = img;
          window.generateSchemeHandler();
        }
        this.syncVideoVisibilityClass();
      }
      this.scheduleNextPosterPreload();
    });

    img.addEventListener("error", () => {
      if (!img.getAttribute("src")) return;
      slot.posterStatus = "error";
      if (slot.posterRetryCount < MAX_POSTER_RETRIES) {
        this.clearPosterRetryTimer(slot);
        const delayMs =
          slot.index === this.currentIndex
            ? 1000 * (slot.posterRetryCount + 1)
            : 2500 * (slot.posterRetryCount + 1);
        slot.posterRetryTimer = window.setTimeout(() => {
          slot.posterRetryTimer = null;
          if (slot.posterStatus !== "error") return;
          slot.posterRetryCount += 1;
          this.ensureSlotPosterLoaded(slot, slot.index === this.currentIndex);
        }, delayMs);
      }
      this.scheduleNextPosterPreload();
    });
  }

  private shouldShowActiveVideo(state: VisualState): boolean {
    const slot = this.activeSlot;
    if (!slot || slot.status === "idle" || slot.status === "error") {
      return false;
    }
    if (state === "playing") {
      return true;
    }
    if (!this.hasDecodedFrame(slot.video)) {
      return false;
    }
    if (state === "paused") {
      // Freeze on the currently decoded video frame when paused after playback,
      // or keep a preloaded frame visible if the current poster is still loading/failed.
      return slot.hasPlayedOnce || !this.isSlotPosterLoaded(slot);
    }
    if (state === "buffering") {
      if (this.preserveVideoDuringHold) {
        return true;
      }
      return !this.isSlotPosterLoaded(slot);
    }
    return false;
  }

  private isVideoLayerVisible(): boolean {
    return (
      this.container.classList.contains("is-playing") ||
      this.container.classList.contains("is-video-visible")
    );
  }

  private syncVideoVisibilityClass(): void {
    const showVideo = this.shouldShowActiveVideo(this.visualState);
    this.container.classList.toggle("is-video-visible", showVideo);
  }

  private hasPlayableBuffer(
    slot: VideoSlot,
    info: BufferInfo,
    minAhead: number,
  ): boolean {
    const v = slot.video;
    if (!this.hasDecodedFrame(v)) return false;
    if (info.full) return true;
    if (
      v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
      info.ahead >= minAhead
    ) {
      return true;
    }
    // Chromium often keeps paused/hidden high-resolution AV1 videos at
    // HAVE_CURRENT_DATA (2) even after buffering many seconds of media.
    // Once a frame is decoded and enough bytes are buffered ahead, calling
    // play() wakes decoding cleanly instead of deadlocking on the poster.
    return info.ahead >= Math.max(minAhead, 1.5);
  }

  private parkSlotDownload(slot: VideoSlot): void {
    slot.loadToken += 1;
    slot.status = "idle";
    slot.codec = "poster";
    slot.lastBufferedEnd = 0;
    slot.lastBufferGrowAt = 0;
    slot.fillRate = 0;
    slot.canPlayThrough = false;
    slot.hasPlayedOnce = false;
    slot.stallCount = 0;
    slot.lastKnownTime = 0;
    slot.networkRetryCount = 0;

    if (!slot.video.paused) {
      slot.video.pause();
    }
    if (slot.video.getAttribute("src")) {
      slot.video.removeAttribute("src");
      slot.video.load();
    }
    this.releaseCachedMedia(slot);
  }

  private getSlotBufferInfo(slot: VideoSlot): BufferInfo {
    const v = slot.video;
    const ct = v.currentTime || 0;
    const duration =
      Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    let bufferedEnd = 0;
    let bufferedSeconds = 0;
    let longestRange = 0;
    let fallbackTime: number | null = null;
    let full = false;

    const ranges = v.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i);
      const end = ranges.end(i);
      const length = end - start;
      bufferedSeconds += length;
      if (start <= ct + BUFFER_EDGE_TOLERANCE_SEC && end >= ct) {
        bufferedEnd = Math.max(bufferedEnd, end);
      }
      if (length >= SWITCH_RESUME_BUFFER_SEC && length > longestRange) {
        longestRange = length;
        fallbackTime = start;
      }
      if (
        duration > 0 &&
        start <= BUFFER_EDGE_TOLERANCE_SEC &&
        end >= duration - BUFFER_EDGE_TOLERANCE_SEC
      ) {
        full = true;
      }
    }

    const ahead = Math.max(0, bufferedEnd - ct);
    const pct = duration > 0
      ? Math.min(99, Math.round((bufferedSeconds / duration) * 100))
      : 0;
    return { ahead, bufferedEnd, duration, full, fallbackTime, pct: full ? 100 : pct };
  }

  private updateSlotBufferMetrics(slot: VideoSlot): BufferInfo {
    const info = this.getSlotBufferInfo(slot);
    const now = Date.now();
    if (info.bufferedEnd > slot.lastBufferedEnd + 0.05) {
      const dtSec = (now - slot.lastBufferGrowAt) / 1000;
      if (slot.lastBufferGrowAt > 0 && dtSec > 0.15 && dtSec < 30) {
        const instRate = (info.bufferedEnd - slot.lastBufferedEnd) / dtSec;
        slot.fillRate =
          slot.fillRate > 0 ? slot.fillRate * 0.65 + instRate * 0.35 : instRate;
      }
      slot.lastBufferedEnd = info.bufferedEnd;
      slot.lastBufferGrowAt = now;
    } else if (info.bufferedEnd < slot.lastBufferedEnd) {
      // The browser can shrink or evict a range while the element is inactive.
      slot.lastBufferedEnd = info.bufferedEnd;
    }
    if (info.full && (slot.status === "loading" || slot.status === "warm")) {
      slot.status = "ready";
      this.updatePreloadAttribute();
    }
    return info;
  }

  private getRequiredBufferAhead(slot: VideoSlot, info: BufferInfo): number {
    const ct = slot.video.currentTime || 0;
    const remaining =
      info.duration > 0 ? Math.max(0, info.duration - ct - 0.35) : 999;

    if (slot.stallCount === 0) {
      let base = Math.max(1.5, this.config.minStartBufferSec ?? 3.0);
      if (info.duration > 0 && info.duration <= 12) {
        base = Math.min(base, Math.max(2.2, info.duration * 0.45));
      }
      return Math.min(base, remaining);
    }

    const resumeBase = Math.max(3.0, this.config.resumeBufferSec ?? 6.0);
    let target: number;
    if (slot.stallCount === 1) {
      target = resumeBase;
    } else if (slot.stallCount === 2) {
      target = resumeBase * 2;
    } else {
      // Cap resume target so long videos never deadlock if the browser
      // suspends paused buffering before reaching 100%.
      target = Math.min(resumeBase * 2.5, remaining);
    }
    return Math.min(target, remaining);
  }

  private updatePreloadAttribute(): void {
    const readyCount = this.slots.filter((s) => {
      if (s.status === "idle" || s.status === "error") return false;
      const info = this.getSlotBufferInfo(s);
      return this.hasPlayableBuffer(s, info, 2);
    }).length;
    this.container.dataset.preloaded = `${readyCount}/${this.slots.length}`;
  }

  private scheduleNextPosterPreload(): void {
    if (
      this.shouldLimitPreloading() ||
      this.isHiddenByCustomBanner ||
      this.isTabHidden
    ) {
      return;
    }
    const active = this.activeSlot;
    if (active && active.item.poster && active.posterStatus === "loading") {
      return;
    }
    for (const slot of this.slots) {
      if (slot.index !== this.currentIndex && slot.posterStatus === "loading") {
        return;
      }
    }
    const n = this.slots.length;
    for (let offset = 1; offset < n; offset++) {
      const idx = (this.currentIndex + offset) % n;
      const candidate = this.slots[idx];
      if (
        candidate &&
        candidate.item.poster &&
        candidate.posterStatus === "idle"
      ) {
        this.ensureSlotPosterLoaded(candidate, false);
        return;
      }
    }
  }

  private setVisualState(state: VisualState): void {
    this.visualState = state;
    this.container.dataset.state = state;
    if (state === "playing") {
      this.preserveVideoDuringHold = false;
      this.container.classList.add("is-playing");
      this.container.classList.add("is-video-visible");
      if (this.onNextVideoReveal) {
        const cb = this.onNextVideoReveal;
        this.onNextVideoReveal = null;
        cb();
      }
    } else {
      this.container.classList.remove("is-playing");
      this.syncVideoVisibilityClass();
    }
    this.updateControlsUI();
  }

  private updateControlsUI(): void {
    const labels = getLabels();
    const item = this.activeSlot?.item;
    const disabledOnDevice = this.isDisabledOnCurrentDevice();

    if (this.toggleBtn) {
      this.toggleBtn.classList.toggle("is-hidden", disabledOnDevice);
      const showPausedIcon =
        this.isManuallyPaused ||
        this.activeSlot.status === "idle" ||
        this.activeSlot.status === "error";
      this.toggleBtn.dataset.paused = showPausedIcon ? "true" : "false";
      this.toggleBtn.classList.toggle(
        "is-buffering",
        this.visualState === "buffering",
      );
      const text =
        this.visualState === "buffering"
          ? labels.buffering
          : showPausedIcon
            ? labels.play
            : labels.pause;
      this.toggleBtn.title = text;
      this.toggleBtn.setAttribute("aria-label", text);
    }

    if (this.nextBtn) {
      const suffix = item && item.name ? ` (${item.name})` : "";
      const text = `${labels.next}${suffix}`;
      this.nextBtn.title = text;
      this.nextBtn.setAttribute("aria-label", text);
    }
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) {
      window.clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private clearBufferPoll(): void {
    if (this.bufferPollTimer !== null) {
      window.clearInterval(this.bufferPollTimer);
      this.bufferPollTimer = null;
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      window.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearPreloadTimer(): void {
    if (this.preloadTimer !== null) {
      window.clearInterval(this.preloadTimer);
      this.preloadTimer = null;
    }
  }

  private clearActiveTimers(): void {
    this.clearStallTimer();
    this.clearBufferPoll();
    this.clearWatchdog();
  }

  private ensurePreloadScheduler(): void {
    if (!this.canBackgroundPreload()) {
      this.clearPreloadTimer();
      return;
    }
    this.scheduleNextPosterPreload();
    if (this.preloadTimer === null) {
      this.preloadTimer = window.setInterval(() => {
        this.tickPreloadQueue();
      }, 500);
    }
    this.tickPreloadQueue();
  }

  private isActiveSlotComfortable(): boolean {
    const active = this.activeSlot;
    if (!active) return false;
    if (active.status === "error") return true;
    const info = this.updateSlotBufferMetrics(active);

    const netIdle =
      active.video.networkState === HTMLMediaElement.NETWORK_IDLE;

    if (this.isOutOfView) {
      return info.full || netIdle;
    }

    if (this.visualState !== "playing" || this.isHoldingForBuffer) {
      return false;
    }

    return (
      info.full ||
      (info.ahead >= 4 && (netIdle || active.canPlayThrough)) ||
      (info.ahead >= 6 && active.fillRate >= 1.15)
    );
  }

  private tickPreloadQueue(): void {
    this.updatePreloadAttribute();
    if (!this.canBackgroundPreload()) {
      this.clearPreloadTimer();
      return;
    }

    const now = Date.now();
    let hasRetryPending = false;

    // Evaluate any currently background-loading inactive slot
    for (const slot of this.slots) {
      if (slot.index === this.currentIndex) continue;
      if (slot.status === "resolving") return;
      if (slot.status === "loading") {
        const info = this.updateSlotBufferMetrics(slot);
        const v = slot.video;
        if (slot.status !== "loading") continue;
        const noProgressFor = now - slot.lastBufferGrowAt;
        if (
          (v.networkState === HTMLMediaElement.NETWORK_IDLE &&
            noProgressFor >= MEDIA_PRELOAD_IDLE_GRACE_MS) ||
          noProgressFor >= MEDIA_NETWORK_NO_PROGRESS_TIMEOUT_MS
        ) {
          // Let the queue advance even when an inactive download stops growing.
          // Keep the element and its ranges for the next foreground activation.
          slot.status = this.hasPlayableBuffer(slot, info, 2) ? "ready" : "warm";
          continue;
        }
        return;
      }
    }

    // Wait until the active video has a comfortable cushion before starting the next background slot
    if (!this.isActiveSlotComfortable()) return;

    // Pick next idle slot in circular switch order so clicking "Next" hits an already-buffered video first
    const n = this.slots.length;
    for (let offset = 1; offset < n; offset++) {
      const idx = (this.currentIndex + offset) % n;
      const candidate = this.slots[idx];
      if (!candidate || candidate.status !== "idle") continue;
      if (candidate.preloadRetryAfter > now) {
        hasRetryPending = true;
        continue;
      }
      void this.startSlotMedia(candidate);
      return;
    }

    // Keep polling if a timed-out slot is waiting for its retry cooldown;
    // otherwise every slot has been preloaded (or errored).
    if (!hasRetryPending) {
      this.clearPreloadTimer();
    }
  }

  private bindSlotEvents(slot: VideoSlot): void {
    const v = slot.video;
    const isActive = () => slot.index === this.currentIndex;

    v.addEventListener("loadedmetadata", () => {
      if (slot.status === "idle") return;
      slot.lastBufferGrowAt = Date.now();
      this.updateSlotBufferMetrics(slot);
      if (isActive()) {
        this.checkActiveBufferReadiness(this.activationToken);
      } else {
        this.tickPreloadQueue();
      }
    });

    v.addEventListener("loadeddata", () => {
      if (slot.status === "idle") return;
      if (slot.codec === "av1") {
        this.av1VerifiedForSession = true;
      }
      slot.lastBufferGrowAt = Date.now();
      this.updateSlotBufferMetrics(slot);
      if (isActive()) {
        this.checkActiveBufferReadiness(this.activationToken);
      } else {
        this.tickPreloadQueue();
      }
    });

    v.addEventListener("canplay", () => {
      if (slot.status === "idle") return;
      this.updateSlotBufferMetrics(slot);
      if (isActive()) {
        this.checkActiveBufferReadiness(this.activationToken);
      } else {
        this.tickPreloadQueue();
      }
    });

    v.addEventListener("canplaythrough", () => {
      if (slot.status === "idle") return;
      slot.canPlayThrough = true;
      this.updateSlotBufferMetrics(slot);
      if (isActive()) {
        if (this.isHoldingForBuffer) {
          this.checkActiveBufferReadiness(this.activationToken);
        }
        this.ensurePreloadScheduler();
      } else {
        this.tickPreloadQueue();
      }
    });

    v.addEventListener("progress", () => {
      if (slot.status === "idle") return;
      this.updateSlotBufferMetrics(slot);
      if (isActive()) {
        if (this.isHoldingForBuffer) {
          this.checkActiveBufferReadiness(this.activationToken);
        }
        this.ensurePreloadScheduler();
      } else {
        this.tickPreloadQueue();
      }
    });

    v.addEventListener("suspend", () => {
      if (slot.status === "idle") return;
      if (isActive()) {
        if (this.isHoldingForBuffer) {
          this.checkActiveBufferReadiness(this.activationToken);
        }
        this.ensurePreloadScheduler();
      } else {
        this.tickPreloadQueue();
      }
    });

    v.addEventListener("playing", () => {
      if (!isActive()) {
        // Inactive pool elements must never play in the background (except while fading out)
        if (v !== this.leavingVideo && !v.paused) v.pause();
        return;
      }
      if (!this.canPlayNow()) {
        v.pause();
        return;
      }
      if (v.paused || slot.status === "error") return;
      if (slot.codec === "av1") {
        this.av1VerifiedForSession = true;
      }
      this.isHoldingForBuffer = false;
      this.decodeWaitStartedAt = 0;
      this.clearBufferPoll();
      slot.hasPlayedOnce = true;
      this.clearStallTimer();
      slot.lastKnownTime = v.currentTime;
      this.revealActiveVideoOnPaintedFrame(this.activationToken);
    });

    v.addEventListener("waiting", () => {
      if (isActive()) {
        this.handleActivePotentialStall();
      }
    });

    v.addEventListener("stalled", () => {
      if (isActive() && !this.isHoldingForBuffer) {
        this.handleActivePotentialStall();
      }
    });

    v.addEventListener("timeupdate", () => {
      if (
        !isActive() ||
        this.isHoldingForBuffer ||
        v.paused ||
        !this.canPlayNow()
      ) {
        return;
      }
      const nowTime = v.currentTime;
      if (Math.abs(nowTime - slot.lastKnownTime) > 0.04) {
        slot.lastKnownTime = nowTime;
        if (
          this.visualState !== "playing" &&
          this.hasDecodedFrame(v)
        ) {
          this.clearStallTimer();
          this.setVisualState("playing");
        }
        this.cachePlayedSlot(slot);
      }
    });

    v.addEventListener("error", () => {
      if (slot.status === "idle") return;
      this.handleSlotError(slot, slot.loadToken, "media-error");
    });
  }

  private bindGlobalEvents(): void {
    this.toggleBtn?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.togglePause();
    });

    this.nextBtn?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.nextBtn) {
        this.nextBtn.classList.remove("is-spinning");
        void this.nextBtn.offsetWidth;
        this.nextBtn.classList.add("is-spinning");
      }
      this.next();
    });

    this.nextBtn?.addEventListener("animationend", () => {
      this.nextBtn?.classList.remove("is-spinning");
    });

    document.addEventListener("visibilitychange", () => {
      this.isTabHidden = document.hidden;
      this.syncPlaybackExecution();
    });

    if ("IntersectionObserver" in window) {
      const io = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          if (!entry) return;
          this.isOutOfView = !entry.isIntersecting;
          this.syncPlaybackExecution();
        },
        { threshold: 0 },
      );
      io.observe(this.header);
    }

    const onEnvChange = () => {
      this.updateControlsUI();
      if (this.isDisabledOnCurrentDevice()) {
        this.pauseAllSlots("poster", true);
      } else if (this.activeSlot.status === "idle" && this.canPlayNow()) {
        void this.activateCurrentSlot();
      } else {
        this.ensurePreloadScheduler();
      }
    };
    this.mobileMq.addEventListener?.("change", onEnvChange);
    const updatePreloadPolicy = () => this.ensurePreloadScheduler();
    this.reducedMotionMq.addEventListener?.("change", updatePreloadPolicy);
    getConnection()?.addEventListener?.("change", updatePreloadPolicy);

    const onPjax = () => {
      this.syncPageBannerState(false);
    };
    window.addEventListener("pjax:success", onPjax);
    window.addEventListener("pjax:complete", onPjax);
  }

  private enterActiveBufferHold(
    token: number,
    maxAhead = Infinity,
    preserveVideo = false,
  ): void {
    if (token !== this.activationToken) return;
    const slot = this.activeSlot;
    this.clearStallTimer();
    this.isHoldingForBuffer = true;
    this.preserveVideoDuringHold =
      preserveVideo && slot.hasPlayedOnce && this.hasDecodedFrame(slot.video);
    this.decodeWaitStartedAt = 0;
    this.bufferTargetCap = maxAhead;
    const now = Date.now();
    this.holdStartedAt = now;
    const info = this.getSlotBufferInfo(slot);
    slot.lastBufferedEnd = info.bufferedEnd;
    slot.lastBufferGrowAt = now;

    if (!slot.video.paused) {
      slot.video.pause();
    }
    this.setVisualState("buffering");

    this.clearBufferPoll();
    this.bufferPollTimer = window.setInterval(() => {
      this.checkActiveBufferReadiness(token);
    }, 400);

    this.checkActiveBufferReadiness(token);
  }

  private checkActiveBufferReadiness(token: number): void {
    if (
      token !== this.activationToken ||
      !this.isHoldingForBuffer ||
      !this.canPlayNow()
    ) {
      return;
    }

    const slot = this.activeSlot;
    if (slot.status === "idle" || slot.status === "resolving") return;
    if (slot.status === "error") {
      this.isHoldingForBuffer = false;
      this.clearBufferPoll();
      this.setVisualState("poster");
      return;
    }

    const info = this.updateSlotBufferMetrics(slot);
    const now = Date.now();
    const v = slot.video;
    const noProgressFor = now - slot.lastBufferGrowAt;
    if (!v.paused && (info.ahead >= 1.5 || info.full)) {
      // Time spent waiting for the first bytes is part of the network wait.
      this.decodeWaitStartedAt ||= now;
      if (now - this.decodeWaitStartedAt >= MEDIA_DECODE_STALL_TIMEOUT_MS) {
        this.handleSlotError(slot, slot.loadToken, "decode-stall");
        return;
      }
    } else {
      this.decodeWaitStartedAt = 0;
    }
    if (noProgressFor >= MEDIA_NETWORK_NO_PROGRESS_TIMEOUT_MS) {
      this.handleSlotError(slot, slot.loadToken, "network-timeout");
      return;
    }
    if (!v.paused) return;

    const required = Math.min(
      this.getRequiredBufferAhead(slot, info),
      this.bufferTargetCap,
    );
    const fastStartReady =
      slot.stallCount === 0 &&
      slot.canPlayThrough &&
      v.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
      info.ahead >= 1.5 &&
      (slot.fillRate >= 1.15 || slot.fillRate === 0);

    // A paused element can stop fetching below the target buffer. Request
    // playback to resume loading, and let it wait natively for the first frame.
    const netIdle = v.networkState === HTMLMediaElement.NETWORK_IDLE;
    const preloadStopped =
      (slot.status === "warm" && netIdle) ||
      (now - this.holdStartedAt >= MEDIA_PRELOAD_IDLE_GRACE_MS &&
        (netIdle ||
          v.networkState === HTMLMediaElement.NETWORK_EMPTY ||
          noProgressFor >= MEDIA_PRELOAD_NO_PROGRESS_GRACE_MS));

    if (
      info.full ||
      (info.ahead > 0 && info.ahead >= required) ||
      fastStartReady ||
      preloadStopped
    ) {
      if (slot.status === "warm") slot.status = "loading";
      this.attemptPlayActive(token);
    }
  }

  private handleActivePotentialStall(): void {
    const slot = this.activeSlot;
    if (
      slot.status === "idle" ||
      this.isHoldingForBuffer ||
      !this.canPlayNow() ||
      slot.video.paused
    ) {
      return;
    }
    if (this.stallTimer !== null) return;

    const token = this.activationToken;
    const stallTime = slot.video.currentTime;
    const debounceMs = Math.max(150, this.config.stallFallbackMs || 400);

    this.stallTimer = window.setTimeout(() => {
      this.stallTimer = null;
      if (
        token !== this.activationToken ||
        this.isHoldingForBuffer ||
        !this.canPlayNow()
      ) {
        return;
      }
      const stuck =
        slot.video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA ||
        Math.abs(slot.video.currentTime - stallTime) < 0.02;
      if (stuck) {
        // Only escalate resume threshold after real playback has started;
        // never penalize cold-start fetches with doubled resume buffers.
        if (slot.hasPlayedOnce && this.visualState === "playing") {
          slot.stallCount += 1;
        }
        this.enterActiveBufferHold(token);
      }
    }, debounceMs);
  }

  private revealActiveVideoOnPaintedFrame(token: number): void {
    const slot = this.activeSlot;
    let settled = false;
    let fallbackTimer: number | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (
        token !== this.activationToken ||
        this.isHoldingForBuffer ||
        !this.canPlayNow() ||
        slot.video.paused
      ) {
        return;
      }
      this.setVisualState("playing");
      this.scheduleAv1FrameDropWatchdog(slot, token);
      this.ensurePreloadScheduler();
    };

    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null;
      if (this.hasDecodedFrame(slot.video)) {
        finish();
      }
    }, 350);

    const videoWithRvfc = slot.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (typeof videoWithRvfc.requestVideoFrameCallback === "function") {
      videoWithRvfc.requestVideoFrameCallback(() => finish());
    } else {
      window.requestAnimationFrame(() => finish());
    }
  }

  private scheduleAv1FrameDropWatchdog(slot: VideoSlot, token: number): void {
    if (
      slot.codec !== "av1" ||
      this.forcedCodec === "av1" ||
      slot.candidateIdx + 1 >= slot.candidates.length
    ) {
      return;
    }
    this.clearWatchdog();
    if (typeof slot.video.getVideoPlaybackQuality !== "function") {
      return;
    }

    const startQuality = slot.video.getVideoPlaybackQuality();
    const startTotal = startQuality.totalVideoFrames;
    const startDropped = startQuality.droppedVideoFrames;

    this.watchdogTimer = window.setTimeout(() => {
      this.watchdogTimer = null;
      if (
        token !== this.activationToken ||
        slot.index !== this.currentIndex ||
        slot.codec !== "av1" ||
        this.visualState !== "playing" ||
        !this.canPlayNow()
      ) {
        return;
      }
      const endQuality = slot.video.getVideoPlaybackQuality();
      const deltaTotal = endQuality.totalVideoFrames - startTotal;
      const deltaDropped = endQuality.droppedVideoFrames - startDropped;

      if (deltaTotal >= 45 && deltaDropped / deltaTotal > 0.25) {
        this.av1DisabledForSession = true;
        slot.candidateIdx += 1;
        this.setVisualState("poster");
        this.loadSlotCandidate(slot);
      }
    }, 3500);
  }

  private refreshActivityTimestamps(): void {
    const now = Date.now();
    this.holdStartedAt = now;
    for (const slot of this.slots) {
      if (slot.status === "loading" || slot.index === this.currentIndex) {
        slot.lastBufferGrowAt = now;
      }
    }
  }

  private getCurrentRouteKey(): string {
    return normalizeRouteKey(window.location.pathname, window.location.search);
  }

  private refreshViewportVisibility(): void {
    const rect = this.header.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    this.isOutOfView = rect.bottom <= 0 || rect.top >= window.innerHeight;
  }

  private pickRandomDifferentIndex(): number {
    const n = this.slots.length;
    if (n <= 1) return this.currentIndex;
    const currentId = this.activeSlot?.item.id;
    const candidates: number[] = [];
    for (let i = 0; i < n; i++) {
      if (i !== this.currentIndex && this.slots[i].item.id !== currentId) {
        candidates.push(i);
      }
    }
    const pool = candidates.length
      ? candidates
      : this.slots.map((_, i) => i).filter((i) => i !== this.currentIndex);

    // Prefer already-buffered slots so page navigation transitions play immediately.
    const playablePool = pool.filter((idx) => {
      const s = this.slots[idx];
      if (!s || s.status === "idle" || s.status === "error") return false;
      const info = this.getSlotBufferInfo(s);
      const minStart = Math.min(this.getRequiredBufferAhead(s, info), 2.0);
      return this.hasPlayableBuffer(s, info, minStart);
    });
    if (playablePool.length) {
      return playablePool[Math.floor(Math.random() * playablePool.length)];
    }

    // Next, prefer a slot that has already started buffering over completely idle ones.
    const loadingPool = pool.filter((idx) => {
      const s = this.slots[idx];
      if (!s || s.status !== "loading") return false;
      return this.getSlotBufferInfo(s).ahead > 0.5;
    });
    if (loadingPool.length) {
      return loadingPool[Math.floor(Math.random() * loadingPool.length)];
    }

    return pool[Math.floor(Math.random() * pool.length)];
  }

  private syncPageBannerState(isInitial: boolean): void {
    const directImg = this.header.querySelector<HTMLImageElement>(":scope > img");
    const hasCustomBanner = directImg?.dataset.customBanner === "true";
    const wasHidden = this.isHiddenByCustomBanner;

    this.isHiddenByCustomBanner = hasCustomBanner;
    this.header.classList.toggle("video-bg-active", !hasCustomBanner);
    this.container.classList.toggle("is-hidden", hasCustomBanner);
    this.controlsEl?.classList.toggle("is-hidden", hasCustomBanner);

    const currentRouteKey = this.getCurrentRouteKey();
    const routeChanged = !isInitial && currentRouteKey !== this.lastRouteKey;
    if (isInitial || routeChanged) {
      this.lastRouteKey = currentRouteKey;
    }

    if (hasCustomBanner) {
      this.clearLeavingTransition();
      this.clearActiveTimers();
      this.clearPreloadTimer();
      if (!this.activeSlot.video.paused) {
        this.activeSlot.video.pause();
      }
      return;
    }

    if (!isInitial) {
      this.refreshViewportVisibility();
    }

    if (isInitial) {
      this.applyPosterForIndex(this.currentIndex);
      if (this.isDisabledOnCurrentDevice()) {
        this.setVisualState("poster");
        return;
      }
      void this.activateCurrentSlot();
      return;
    }

    if (
      routeChanged &&
      this.config.randomOnNavigate !== false &&
      this.slots.length > 1
    ) {
      const nextIndex = this.pickRandomDifferentIndex();
      if (nextIndex !== this.currentIndex) {
        this.refreshActivityTimestamps();
        this.selectIndex(nextIndex, !wasHidden);
        return;
      }
    }

    if (wasHidden) {
      this.refreshActivityTimestamps();
      this.applyPosterForIndex(this.currentIndex);
      if (window.generateSchemeHandler && this.posterImg.src) {
        window.bannerElement = this.posterImg;
        window.generateSchemeHandler();
      }
    }
    if (this.activeSlot.status === "idle") {
      this.applyPosterForIndex(this.currentIndex);
      if (this.isDisabledOnCurrentDevice()) {
        this.setVisualState("poster");
        return;
      }
      if (this.canPlayNow()) {
        void this.activateCurrentSlot();
      }
    } else {
      this.syncPlaybackExecution();
    }
  }

  private syncPlaybackExecution(): void {
    const slot = this.activeSlot;
    if (this.canPlayNow()) {
      this.refreshActivityTimestamps();
      if (slot.status === "idle") {
        void this.activateCurrentSlot();
        return;
      }
      if (slot.status === "resolving" || slot.status === "error") return;
      if (this.isHoldingForBuffer) {
        if (this.bufferPollTimer === null) {
          const token = this.activationToken;
          this.bufferPollTimer = window.setInterval(() => {
            this.checkActiveBufferReadiness(token);
          }, 400);
        }
        this.checkActiveBufferReadiness(this.activationToken);
      } else if (slot.video.paused) {
        this.enterActiveBufferHold(this.activationToken, 2, true);
      }
      this.ensurePreloadScheduler();
    } else {
      this.clearLeavingTransition();
      this.clearActiveTimers();
      this.decodeWaitStartedAt = 0;
      if (!slot.video.paused) {
        slot.video.pause();
      }
      if (this.isManuallyPaused) {
        this.isHoldingForBuffer = false;
        this.preserveVideoDuringHold = false;
        this.setVisualState("paused");
      }
      if (this.canBackgroundPreload()) {
        this.ensurePreloadScheduler();
      } else {
        this.clearPreloadTimer();
      }
    }
  }

  private clearLeavingTransition(): void {
    this.transitionToken += 1;
    this.onNextVideoReveal = null;

    if (this.leavingRaf !== null) {
      window.cancelAnimationFrame(this.leavingRaf);
      this.leavingRaf = null;
    }
    if (this.leavingTimer !== null) {
      window.clearTimeout(this.leavingTimer);
      this.leavingTimer = null;
    }
    if (this.leavingEndCleanup) {
      this.leavingEndCleanup();
      this.leavingEndCleanup = null;
    }

    this.container.classList.remove("is-crossfade-preparing");

    if (this.leavingVideo) {
      const oldVideo = this.leavingVideo;
      this.leavingVideo = null;
      oldVideo.classList.remove("is-leaving", "is-fading-out");
      if (oldVideo !== this.activeSlot?.video && !oldVideo.paused) {
        oldVideo.pause();
      }
    }

    if (this.posterLeavingImg) {
      this.posterLeavingImg.classList.remove("is-leaving", "is-fading-out");
      if (this.posterLeavingImg.hasAttribute("src")) {
        this.posterLeavingImg.removeAttribute("src");
      }
    }

    if (this.leavingEl) {
      this.leavingEl.classList.remove("is-leaving", "is-fading-out");
      this.leavingEl = null;
    }
  }

  private mountLeavingLayer(
    outgoingSlot: VideoSlot | undefined,
    outgoingWasPlaying: boolean,
    outgoingPosterSrc: string,
    outgoingPos: string,
    outgoingMobilePos: string,
  ): HTMLElement | null {
    if (
      outgoingWasPlaying &&
      outgoingSlot &&
      outgoingSlot.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      const v = outgoingSlot.video;
      this.leavingVideo = v;
      this.leavingEl = v;
      v.classList.remove("is-fading-out");
      v.classList.add("is-leaving");
      return v;
    }

    if (this.posterLeavingImg && outgoingPosterSrc) {
      const img = this.posterLeavingImg;
      img.style.setProperty("--slot-pos", outgoingPos);
      img.style.setProperty("--slot-pos-mobile", outgoingMobilePos);
      img.src = outgoingPosterSrc;
      img.classList.remove("is-fading-out");
      img.classList.add("is-leaving");
      this.leavingEl = img;
      return img;
    }

    return null;
  }

  private waitForPosterReady(
    slot: VideoSlot | undefined,
    maxWaitMs = 250,
  ): Promise<void> {
    if (!slot || !slot.item.poster) return Promise.resolve();
    if (this.isSlotPosterLoaded(slot)) {
      return Promise.resolve();
    }
    const img = slot.posterImg;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        img.removeEventListener("load", done);
        img.removeEventListener("error", done);
        resolve();
      };
      const timer = window.setTimeout(done, maxWaitMs);
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", done, { once: true });
      if (
        img.complete &&
        img.naturalWidth > 0 &&
        typeof img.decode === "function"
      ) {
        img.decode().then(done, done);
      }
    });
  }

  private waitForActiveVideoPaint(maxWaitMs = 180): Promise<void> {
    if (this.visualState === "playing") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (this.onNextVideoReveal === done) {
          this.onNextVideoReveal = null;
        }
        resolve();
      };
      const timer = window.setTimeout(done, maxWaitMs);
      this.onNextVideoReveal = done;
    });
  }

  private async runCrossfadeDissolve(
    leavingEl: HTMLElement,
    token: number,
    nextSlot: VideoSlot | undefined,
    expectFastVideo: boolean,
  ): Promise<void> {
    const posterPromise = this.waitForPosterReady(nextSlot, 250);
    if (expectFastVideo) {
      if (!this.isVideoLayerVisible()) {
        await this.waitForActiveVideoPaint(180);
      }
      if (token !== this.transitionToken) return;
      if (!this.isVideoLayerVisible()) {
        await posterPromise;
      }
    } else if (!this.isVideoLayerVisible()) {
      await posterPromise;
    }

    if (token !== this.transitionToken) return;

    // Commit incoming opacity (under .is-crossfade-preparing) and leaving opacity: 1 before fading
    void this.container.offsetWidth;
    void leavingEl.offsetWidth;

    this.leavingRaf = window.requestAnimationFrame(() => {
      this.leavingRaf = null;
      if (token !== this.transitionToken) return;

      this.container.classList.remove("is-crossfade-preparing");
      leavingEl.classList.add("is-fading-out");

      const onEnd = (ev: TransitionEvent) => {
        if (ev.target !== leavingEl || ev.propertyName !== "opacity") return;
        if (token === this.transitionToken) {
          this.clearLeavingTransition();
        }
      };
      leavingEl.addEventListener("transitionend", onEnd);
      this.leavingEndCleanup = () => {
        leavingEl.removeEventListener("transitionend", onEnd);
      };

      this.leavingTimer = window.setTimeout(() => {
        this.leavingTimer = null;
        if (token === this.transitionToken) {
          this.clearLeavingTransition();
        }
      }, this.transitionMs + 160);
    });
  }

  private syncActivePosterElementClasses(): void {
    for (const slot of this.slots) {
      const active = slot.index === this.currentIndex;
      slot.posterImg.classList.toggle("is-active-poster", active);
      if (active) {
        slot.posterImg.id = "video-bg-poster";
      } else if (slot.posterImg.id === "video-bg-poster") {
        slot.posterImg.removeAttribute("id");
      }
    }
  }

  private applyPosterForIndex(index: number): void {
    const slot = this.slots[index];
    if (!slot) return;
    const item = slot.item;
    const pos = item.position || "50% 45%";
    const mobilePos = item.mobilePosition || pos;

    this.container.style.setProperty("--video-bg-pos", pos);
    this.container.style.setProperty("--video-bg-pos-mobile", mobilePos);
    slot.posterImg.style.setProperty("--slot-pos", pos);
    slot.posterImg.style.setProperty("--slot-pos-mobile", mobilePos);
    this.syncActivePosterElementClasses();

    try {
      sessionStorage.setItem("reimu_video_bg_last_id", String(item.id || index));
    } catch {
      // Ignore storage errors
    }

    if (item.poster) {
      this.ensureSlotPosterLoaded(slot, true);
      if (
        this.isSlotPosterLoaded(slot) &&
        !this.isHiddenByCustomBanner &&
        window.generateSchemeHandler
      ) {
        window.bannerElement = slot.posterImg;
        window.generateSchemeHandler();
      }
    }

    this.updateControlsUI();
  }

  private syncActiveVideoElementClasses(): void {
    for (const slot of this.slots) {
      const active = slot.index === this.currentIndex;
      const isLeaving = slot.video === this.leavingVideo;
      slot.video.classList.toggle("is-active-player", active);
      if (active) {
        slot.video.id = "video-bg-player";
      } else {
        if (slot.video.id === "video-bg-player") {
          slot.video.removeAttribute("id");
        }
        if (!isLeaving && !slot.video.paused) {
          slot.video.pause();
        }
      }
    }
  }

  private async canSmoothlyDecodeAv1(meta: VideoBgAv1Meta): Promise<boolean> {
    if (this.forcedCodec === "av1") return true;
    if (this.forcedCodec === "h264") return false;
    if (this.av1DisabledForSession) return false;
    if (this.isMobileDevice()) return false;

    const codecs = meta.codecs || "av01.0.13M.10";
    const contentType = `video/mp4; codecs="${codecs}"`;
    const probeVideo = this.activeSlot?.video;
    if (!probeVideo || !probeVideo.canPlayType(contentType)) {
      return false;
    }

    const cacheKey = `${codecs}|${meta.width}x${meta.height}@${meta.framerate}`;
    if (this.av1SupportCache.has(cacheKey)) {
      return this.av1SupportCache.get(cacheKey)!;
    }

    let allowAv1 = false;
    const mc = navigator.mediaCapabilities;
    if (mc && typeof mc.decodingInfo === "function") {
      try {
        const info = await mc.decodingInfo({
          type: "file",
          video: {
            contentType,
            width: meta.width || 3840,
            height: meta.height || 2160,
            framerate: meta.framerate || 60,
            bitrate: meta.bitrate || 3000000,
          },
        });
        const dpr = window.devicePixelRatio || 1;
        const physicalLongEdge =
          Math.max(window.screen.width || 0, window.screen.height || 0) * dpr;
        const cpuCores = navigator.hardwareConcurrency || 4;

        if (info.supported && info.smooth && info.powerEfficient) {
          allowAv1 = true;
        } else if (
          info.supported &&
          info.smooth &&
          physicalLongEdge >= 2560 &&
          cpuCores >= 8
        ) {
          allowAv1 = true;
        }
      } catch {
        allowAv1 = false;
      }
    }

    this.av1SupportCache.set(cacheKey, allowAv1);
    return allowAv1;
  }

  private async resolveCandidates(item: VideoBgItem): Promise<SourceCandidate[]> {
    const hasAv1 = Boolean(item.av1 && item.av1 !== item.h264);
    const hasH264 = Boolean(item.h264);

    if (!hasAv1 && hasH264) {
      return [{ codec: "h264", url: item.h264 }];
    }
    if (hasAv1 && !hasH264) {
      return [{ codec: "av1", url: item.av1 }];
    }
    if (!hasAv1 && !hasH264) {
      return [];
    }

    const preferAv1 = await this.canSmoothlyDecodeAv1(item.av1Meta);
    if (preferAv1) {
      return [
        { codec: "av1", url: item.av1 },
        { codec: "h264", url: item.h264 },
      ];
    }
    return [{ codec: "h264", url: item.h264 }];
  }

  private async startSlotMedia(slot: VideoSlot): Promise<void> {
    const slotToken = ++slot.loadToken;
    slot.status = "resolving";
    slot.networkRetryCount = 0;
    slot.preloadRetryAfter = 0;

    const candidates = await this.resolveCandidates(slot.item);
    if (slotToken !== slot.loadToken) return;

    if (!candidates.length) {
      slot.status = "error";
      slot.codec = "poster";
      if (slot.index === this.currentIndex) {
        this.container.dataset.codec = "poster";
        this.setVisualState("poster");
      }
      return;
    }

    const cached = await this.playedVideoCache?.read(candidates);
    if (slotToken !== slot.loadToken) return;
    if (cached && cached.index !== 0) {
      const [localCandidate] = candidates.splice(cached.index, 1);
      candidates.unshift(localCandidate);
    }
    slot.candidates = candidates;
    slot.candidateIdx = 0;
    this.loadSlotCandidate(slot, cached?.data);
  }

  private cachePlayedSlot(slot: VideoSlot): void {
    if (
      !this.playedVideoCache ||
      !slot.hasPlayedOnce ||
      slot.cachedMediaUrl ||
      this.shouldLimitPreloading() ||
      (this.config.preloadDisableOnMobile && this.isMobileDevice())
    ) {
      return;
    }
    // Let the first playback fetch have priority over the full-file download.
    if (
      slot.video.networkState !== HTMLMediaElement.NETWORK_IDLE &&
      !this.getSlotBufferInfo(slot).full
    ) {
      return;
    }
    const url = slot.candidates[slot.candidateIdx]?.url;
    if (url) this.playedVideoCache.remember(url);
  }

  private releaseCachedMedia(slot: VideoSlot): void {
    if (slot.cachedMediaUrl) {
      URL.revokeObjectURL(slot.cachedMediaUrl);
      slot.cachedMediaUrl = undefined;
    }
  }

  private loadSlotCandidate(slot: VideoSlot, cached?: Blob): void {
    slot.loadToken += 1;
    const isActive = slot.index === this.currentIndex;
    if (isActive ? !this.canPlayNow() : !this.canBackgroundPreload()) {
      slot.status = "idle";
      slot.codec = "poster";
      if (slot.video.getAttribute("src")) {
        slot.video.removeAttribute("src");
        slot.video.load();
      }
      this.releaseCachedMedia(slot);
      return;
    }
    const candidate = slot.candidates[slot.candidateIdx];
    if (!candidate) {
      slot.status = "error";
      slot.codec = "poster";
      if (isActive) {
        this.container.dataset.codec = "poster";
        this.isHoldingForBuffer = false;
        this.clearActiveTimers();
        this.setVisualState("poster");
      } else {
        this.tickPreloadQueue();
      }
      return;
    }

    const now = Date.now();
    slot.status = "loading";
    slot.codec = candidate.codec;
    slot.lastBufferedEnd = 0;
    slot.lastBufferGrowAt = now;
    slot.fillRate = 0;
    slot.canPlayThrough = false;
    slot.hasPlayedOnce = false;
    slot.stallCount = 0;
    slot.lastKnownTime = 0;

    slot.video.muted = true;
    slot.video.loop = true;
    slot.video.playsInline = true;
    slot.video.preload = "auto";
    this.releaseCachedMedia(slot);
    if (cached) slot.cachedMediaUrl = URL.createObjectURL(cached);
    slot.video.src = slot.cachedMediaUrl ?? candidate.url;
    slot.video.load();

    if (isActive) {
      this.container.dataset.codec = candidate.codec;
      this.enterActiveBufferHold(this.activationToken);
    }
    this.updatePreloadAttribute();
  }

  private async activateCurrentSlot(isSwitch = false): Promise<void> {
    const token = ++this.activationToken;
    this.clearActiveTimers();
    this.isHoldingForBuffer = false;
    this.preserveVideoDuringHold = false;
    this.syncActiveVideoElementClasses();

    const slot = this.activeSlot;
    if (!slot) return;

    this.container.dataset.codec = slot.codec;

    if (!this.canPlayNow()) {
      this.setVisualState(this.isManuallyPaused ? "paused" : "poster");
      return;
    }

    // An automatic AV1 downgrade applies to new loads. Reuse any already
    // loaded candidate and let its own playback determine whether to fall back.
    const needsCodecSwitch =
      this.forcedCodec !== null &&
      slot.codec !== "poster" &&
      slot.codec !== this.forcedCodec;

    if (
      slot.status === "idle" ||
      slot.status === "error" ||
      needsCodecSwitch
    ) {
      this.setVisualState("buffering");
      await this.startSlotMedia(slot);
      return;
    }

    if (slot.status === "resolving") {
      this.setVisualState("buffering");
      return;
    }

    if (isSwitch) {
      const info = this.getSlotBufferInfo(slot);
      if (
        !info.full &&
        info.ahead < SWITCH_RESUME_BUFFER_SEC &&
        info.fallbackTime !== null
      ) {
        // A looping background can resume elsewhere when its old position is
        // at the edge of a range or its old range was evicted.
        slot.video.currentTime = info.fallbackTime;
      }
    }
    this.enterActiveBufferHold(
      token,
      isSwitch ? SWITCH_RESUME_BUFFER_SEC : 2,
      !isSwitch,
    );
  }

  private attemptPlayActive(token: number): void {
    if (token !== this.activationToken || !this.canPlayNow()) return;
    const slot = this.activeSlot;
    const slotToken = slot.loadToken;

    slot.video.play()?.catch((err: DOMException) => {
      if (
        token !== this.activationToken ||
        slotToken !== slot.loadToken ||
        slot !== this.activeSlot ||
        !this.canPlayNow() ||
        err.name === "AbortError"
      ) {
        return;
      }
      if (err.name === "NotAllowedError") {
        this.isManuallyPaused = true;
        this.pauseAllSlots("paused", false);
      } else {
        this.handleSlotError(slot, slotToken, "media-error");
      }
    });
  }

  private handleSlotError(
    slot: VideoSlot,
    slotToken: number,
    reason: SlotErrorReason = "media-error",
  ): void {
    if (slotToken !== slot.loadToken) return;
    if (slot.cachedMediaUrl) {
      const url = slot.candidates[slot.candidateIdx]?.url;
      if (url) this.playedVideoCache?.discard(url);
      this.loadSlotCandidate(slot);
      return;
    }
    const isActive = slot.index === this.currentIndex;
    const mediaErrCode = slot.video.error?.code;
    const networkErrConst =
      typeof MediaError !== "undefined" ? MediaError.MEDIA_ERR_NETWORK : 2;
    const isNetworkMediaError = mediaErrCode === networkErrConst;
    const isCodecFailure =
      reason === "decode-stall" ||
      (reason === "media-error" && !isNetworkMediaError);

    if (slot.codec === "av1" && isCodecFailure && !this.av1VerifiedForSession) {
      this.av1DisabledForSession = true;
    }

    // A real network error can stop the element's media request entirely.
    if (!isActive && !isCodecFailure) {
      slot.preloadRetryAfter = Date.now() + BG_TIMEOUT_RETRY_COOLDOWN_MS;
      this.parkSlotDownload(slot);
      this.tickPreloadQueue();
      return;
    }

    // Active slot network timeout/drop: retry current candidate once before falling back.
    if (
      isActive &&
      !isCodecFailure &&
      slot.networkRetryCount < 1 &&
      slot.candidates[slot.candidateIdx]
    ) {
      slot.networkRetryCount += 1;
      this.setVisualState("poster");
      this.loadSlotCandidate(slot);
      return;
    }

    if (slot.candidateIdx + 1 < slot.candidates.length) {
      slot.candidateIdx += 1;
      slot.networkRetryCount = 0;
      if (isActive) {
        this.setVisualState("poster");
      }
      this.loadSlotCandidate(slot);
    } else {
      slot.status = "error";
      slot.codec = "poster";
      if (isActive) {
        this.isHoldingForBuffer = false;
        this.decodeWaitStartedAt = 0;
        this.clearActiveTimers();
        slot.video.pause();
        this.container.dataset.codec = "poster";
        this.setVisualState("poster");
        this.ensurePreloadScheduler();
      } else {
        this.tickPreloadQueue();
      }
    }
    this.updatePreloadAttribute();
  }

  private pauseAllSlots(state: VisualState, releaseMedia: boolean): void {
    this.clearLeavingTransition();
    this.clearActiveTimers();
    this.clearPreloadTimer();
    this.isHoldingForBuffer = false;
    this.preserveVideoDuringHold = false;
    this.decodeWaitStartedAt = 0;

    for (const slot of this.slots) {
      if (!slot.video.paused) {
        slot.video.pause();
      }
      if (releaseMedia) {
        slot.loadToken += 1;
        slot.status = "idle";
        slot.codec = "poster";
        slot.hasPlayedOnce = false;
        if (slot.video.getAttribute("src")) {
          slot.video.removeAttribute("src");
          slot.video.load();
        }
        this.releaseCachedMedia(slot);
      }
    }

    if (releaseMedia) {
      this.container.dataset.codec = "poster";
    }
    this.updatePreloadAttribute();
    this.setVisualState(state);
  }

  // Public interactive controls
  public togglePause(): void {
    if (this.isDisabledOnCurrentDevice() || this.isHiddenByCustomBanner) return;

    if (
      this.isManuallyPaused ||
      this.activeSlot.status === "idle" ||
      this.activeSlot.status === "error"
    ) {
      this.isManuallyPaused = false;
      void this.activateCurrentSlot();
    } else {
      this.isManuallyPaused = true;
      this.pauseAllSlots("paused", false);
    }
  }

  public next(): void {
    if (this.slots.length <= 1) return;
    const nextIndex = (this.currentIndex + 1) % this.slots.length;
    this.selectIndex(nextIndex);
  }

  public nextRandom(animate = true): void {
    if (this.slots.length <= 1) return;
    const nextIndex = this.pickRandomDifferentIndex();
    if (nextIndex !== this.currentIndex) {
      this.selectIndex(nextIndex, animate);
    }
  }

  public selectById(id: string): boolean {
    const idx = this.slots.findIndex((s) => s.item.id === id);
    if (idx < 0) return false;
    this.selectIndex(idx);
    return true;
  }

  public selectIndex(index: number, animate = true): void {
    if (
      index < 0 ||
      index >= this.slots.length ||
      index === this.currentIndex
    ) {
      return;
    }

    const outgoingSlot = this.activeSlot;
    const outgoingWasVideoVisible = Boolean(
      outgoingSlot &&
        this.isVideoLayerVisible() &&
        this.hasDecodedFrame(outgoingSlot.video),
    );
    const outgoingPosterSrc =
      outgoingSlot && this.isSlotPosterLoaded(outgoingSlot)
        ? outgoingSlot.posterImg.currentSrc ||
          outgoingSlot.posterImg.getAttribute("src") ||
          outgoingSlot.item.poster ||
          ""
        : "";
    const outgoingPos = outgoingSlot?.item.position || "50% 45%";
    const outgoingMobilePos = outgoingSlot?.item.mobilePosition || outgoingPos;

    // Clean up any in-progress transition before mutating currentIndex
    this.clearLeavingTransition();

    const shouldCrossfade =
      animate &&
      !this.reducedMotionMq.matches &&
      this.transitionMs > 0 &&
      !this.isHiddenByCustomBanner;

    const token = ++this.transitionToken;
    let leavingEl: HTMLElement | null = null;

    if (shouldCrossfade) {
      leavingEl = this.mountLeavingLayer(
        outgoingSlot,
        outgoingWasVideoVisible,
        outgoingPosterSrc,
        outgoingPos,
        outgoingMobilePos,
      );
      if (leavingEl) {
        this.container.classList.add("is-crossfade-preparing");
      }
    }

    this.currentIndex = index;
    this.applyPosterForIndex(index);

    const canPlay = this.canPlayNow();
    if (canPlay) {
      void this.activateCurrentSlot(true);
    } else {
      this.syncActiveVideoElementClasses();
      this.setVisualState(this.isManuallyPaused ? "paused" : "poster");
    }

    if (leavingEl) {
      const nextSlot = this.activeSlot;
      const nextInfo = nextSlot ? this.getSlotBufferInfo(nextSlot) : null;
      const expectFastVideo = Boolean(
        canPlay &&
          nextInfo &&
          (nextInfo.full || nextInfo.ahead >= SWITCH_RESUME_BUFFER_SEC),
      );
      void this.runCrossfadeDissolve(
        leavingEl,
        token,
        nextSlot,
        expectFastVideo,
      );
    }
  }

  public forceCodec(codec: CodecKind | null): void {
    this.forcedCodec = codec;
    this.av1SupportCache.clear();
    if (codec === "av1") {
      this.av1DisabledForSession = false;
    } else if (codec === null) {
      this.av1DisabledForSession = false;
      this.av1VerifiedForSession = false;
    }
    this.pauseAllSlots("poster", true);
    if (this.canPlayNow()) {
      void this.activateCurrentSlot();
    }
  }

  public getState() {
    const active = this.activeSlot;
    const activeBuf = this.getSlotBufferInfo(active);
    return {
      index: this.currentIndex,
      id: active?.item.id || "",
      name: active?.item.name || "",
      state: this.visualState,
      codec: active?.codec || "poster",
      videoSrc:
        active?.video.currentSrc || active?.video.getAttribute("src") || "",
      posterSrc:
        this.posterImg.currentSrc || this.posterImg.getAttribute("src") || "",
      posterStatus: active?.posterStatus || "idle",
      videoVisible: this.isVideoLayerVisible(),
      paused: active ? active.video.paused : true,
      manuallyPaused: this.isManuallyPaused,
      hiddenByCustomBanner: this.isHiddenByCustomBanner,
      holdingForBuffer: this.isHoldingForBuffer,
      stallCount: active?.stallCount || 0,
      bufferedAhead: Number(activeBuf.ahead.toFixed(2)),
      duration: Number(activeBuf.duration.toFixed(2)),
      fillRate: Number((active?.fillRate || 0).toFixed(2)),
      readyState: active?.video.readyState || 0,
      preloaded: this.container.dataset.preloaded || "0/0",
      transitionMs: this.transitionMs,
      transitioning: this.leavingEl !== null,
      slots: this.slots.map((s) => {
        const b = this.getSlotBufferInfo(s);
        return {
          id: s.item.id,
          status: s.status,
          posterStatus: s.posterStatus,
          codec: s.codec,
          readyState: s.video.readyState,
          bufferedAhead: Number(b.ahead.toFixed(2)),
          bufferedPct: b.pct,
        };
      }),
    };
  }
}

function bootVideoBackground(): void {
  const config = window.__VIDEO_BG_CONFIG__;
  if (!config || !config.enable || !config.items || !config.items.length) {
    return;
  }
  const header = document.getElementById("header");
  const container = document.getElementById("header-video-bg");
  const posterImg = document.getElementById(
    "video-bg-poster",
  ) as HTMLImageElement | null;
  const video = document.getElementById(
    "video-bg-player",
  ) as HTMLVideoElement | null;

  if (!header || !container || !posterImg || !video) {
    return;
  }
  if (document.readyState === "loading" && container.dataset.bgDomReady !== "1") {
    return;
  }
  if (window.__videoBgController) {
    return;
  }

  window.__videoBgController = new VideoBackgroundController(
    config,
    header,
    container,
    posterImg,
    video,
  );
}

window.__bootVideoBackground = bootVideoBackground;
bootVideoBackground();

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootVideoBackground, {
    once: true,
  });
}
