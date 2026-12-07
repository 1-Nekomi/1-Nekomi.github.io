#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const publicDir = path.resolve(process.argv[2] || "public");
const rawBaseUrl = process.argv[3] || "https://nekomi.com.cn/";
const baseOrigin = rawBaseUrl.replace(/\/+$/, "");

const TARGET_EXTENSIONS = new Set([".html", ".xml", ".json"]);
const SKIP_DIRS = new Set([
  "resources",
  "images",
  "avatar",
  "poster",
  "music",
  "video-bg-cache",
]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Replace literal "+" with "%2B" only in the URL pathname (before "?" or "#").
function encodePlusInPath(urlPath) {
  if (!urlPath.includes("+")) return urlPath;
  const suffixIdx = urlPath.search(/[?#]/);
  if (suffixIdx === -1) {
    return urlPath.replace(/\+/g, "%2B");
  }
  const pathname = urlPath.slice(0, suffixIdx);
  const suffix = urlPath.slice(suffixIdx);
  return pathname.replace(/\+/g, "%2B") + suffix;
}

// 1. Absolute internal URLs starting with BASE_URL origin
//    Covers quoted/unquoted minified HTML attributes, meta refresh, canonical, og:url, XML <loc>, JSON-LD, etc.
const absInternalRe = new RegExp(
  `(${escapeRegExp(baseOrigin)})(\\/[^\\s"'<>\\\\)]*)`,
  "g"
);

// 2. Root-relative internal URLs in HTML attributes and JS/JSON url/permalink fields
//    Covers heatmap url:"/post/...", algolia.json "permalink":"/post/...", and root-relative href/src/action/data-url.
const relInternalRe =
  /((?:href|src|action|data-url)\s*=\s*["']?|(?:["']?(?:url|permalink)["']?\s*:\s*["']))(\/(?:post|tags|categories|archives|page|en|ja|zh-cn|zh-tw)\/[^\s"'<>\\)]*)/g;

let scannedFiles = 0;
let modifiedFiles = 0;
let totalReplacements = 0;

function walk(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === publicDir && SKIP_DIRS.has(entry.name)) continue;
      walk(fullPath);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!TARGET_EXTENSIONS.has(ext)) continue;

    scannedFiles++;
    const original = fs.readFileSync(fullPath, "utf8");
    if (!original.includes("+")) continue;

    let fileChanges = 0;
    let updated = original.replace(absInternalRe, (match, origin, urlPath) => {
      const encoded = encodePlusInPath(urlPath);
      if (encoded !== urlPath) {
        fileChanges++;
        return origin + encoded;
      }
      return match;
    });

    updated = updated.replace(relInternalRe, (match, prefix, urlPath) => {
      const encoded = encodePlusInPath(urlPath);
      if (encoded !== urlPath) {
        fileChanges++;
        return prefix + encoded;
      }
      return match;
    });

    if (updated !== original) {
      fs.writeFileSync(fullPath, updated, "utf8");
      modifiedFiles++;
      totalReplacements += fileChanges;
    }
  }
}

walk(publicDir);
console.log(
  `[encode-plus-urls] Scanned ${scannedFiles} files, updated ${modifiedFiles} files (${totalReplacements} URL replacements) for origin ${baseOrigin}`
);
