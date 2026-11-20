/**
 * Progress screenshots: while a background task works in her browser, Orin keeps a small picture
 * of the page at key steps (opening a page, clicking, pressing, choosing), like a Sesame agent
 * shows its work. They go in the task's Activity view and as a thumbnail on the running task card;
 * the chat stays clean.
 *
 * Kept small on purpose: the browser takes a compressed viewport JPEG with password, card and
 * one-time-code fields masked out before the picture is taken (orin_browser.py "progress"); the
 * server makes a ~320px thumbnail; files live in the media folder (not in the database, so they
 * cost no Firebase reads or writes) and are pruned: the last few per task, and nothing older
 * than three days. They do not survive a server restart (Render's free disk is wiped), which is
 * fine for progress pictures; the task's text log does.
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import jpeg from 'jpeg-js';
import type { AgentStore } from './store.js';

export const SHOT_EVENT = 'screenshot';
export const KEEP_PER_TASK = 8;
export const MAX_FILES = 300;
export const MAX_AGE_MS = 3 * 86_400_000;
export const MIN_GAP_MS = 12_000;
const THUMB_W = 320;
const MAX_FULL_BYTES = 400_000;

const lastShot = new Map<string, number>();

/** browser actions worth a picture (not reads, waits, scrolls or typing secrets) */
export function worthAShot(action: string, a: { login?: string; card?: string; enter?: boolean }, taskId?: string, now = Date.now()): boolean {
  if (!taskId) return false;
  if (a.login || a.card) return false;
  if (!['open', 'click', 'press', 'select', 'back', 'reload', 'type'].includes(action)) return false;
  if (action === 'type' && !a.enter) return false;
  const prev = lastShot.get(taskId) ?? 0;
  if (action !== 'open' && now - prev < MIN_GAP_MS) return false;
  return true;
}

/** a box-filter downscale of a JPEG to `width` pixels wide, re-encoded at quality 60 */
export function thumbnail(bytes: Uint8Array, width = THUMB_W): Uint8Array {
  const img = jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256 });
  if (img.width <= width) return jpeg.encode({ data: img.data, width: img.width, height: img.height }, 60).data;
  const scale = img.width / width;
  const height = Math.max(1, Math.round(img.height / scale));
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * scale), y1 = Math.min(img.height, Math.max(y0 + 1, Math.floor((y + 1) * scale)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * scale), x1 = Math.min(img.width, Math.max(x0 + 1, Math.floor((x + 1) * scale)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++)
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * img.width + xx) * 4;
          r += img.data[i]!;
          g += img.data[i + 1]!;
          b += img.data[i + 2]!;
          n++;
        }
      const o = (y * width + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 255;
    }
  }
  return jpeg.encode({ data: out, width, height }, 60).data;
}

export interface ShotEvent {
  full: string;
  thumb: string;
  url: string;
  title: string;
  step: string;
  at: number;
}

/** Saves one progress picture for a task and records it in the task's events. */
export function saveProgressShot(
  st: AgentStore,
  mediaDir: string,
  _baseUrl: string,
  taskId: string,
  bytes: Uint8Array,
  meta: { url: string; title: string; step: string },
): ShotEvent | null {
  if (!bytes.length || bytes.length > MAX_FULL_BYTES) return null;
  let thumb: Uint8Array;
  try {
    thumb = thumbnail(bytes);
  } catch {
    return null;
  }
  const dir = join(mediaDir, 'progress');
  mkdirSync(dir, { recursive: true });
  const id = `${taskId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  writeFileSync(join(dir, `${id}.jpg`), bytes);
  writeFileSync(join(dir, `${id}-t.jpg`), thumb);
  lastShot.set(taskId, Date.now());
  const ev: ShotEvent = {
    // relative paths: the app puts its server address in front (keeps the event under 500 characters)
    full: `/v1/media/progress/${id}.jpg`,
    thumb: `/v1/media/progress/${id}-t.jpg`,
    url: meta.url.slice(0, 160),
    title: meta.title.slice(0, 80),
    step: meta.step.slice(0, 60),
    at: Date.now(),
  };
  st.addTaskEvent(taskId, SHOT_EVENT, JSON.stringify(ev));
  prune(dir, taskId.slice(0, 8));
  return ev;
}

/** keeps the newest KEEP_PER_TASK pictures of this task, at most MAX_FILES overall, none older than MAX_AGE_MS */
export function prune(dir: string, taskPrefix?: string): void {
  if (!existsSync(dir)) return;
  const now = Date.now();
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jpg') && !f.endsWith('-t.jpg'))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  const drop = (f: string) => {
    for (const n of [f, f.replace(/\.jpg$/, '-t.jpg')])
      try {
        unlinkSync(join(dir, n));
      } catch {
        /* gone */
      }
  };
  let mine = 0;
  files.forEach((x, i) => {
    const isMine = taskPrefix && x.f.startsWith(`${taskPrefix}-`);
    if (isMine) mine++;
    if (now - x.t > MAX_AGE_MS || i >= MAX_FILES / 2 || (isMine && mine > KEEP_PER_TASK)) drop(x.f);
  });
}

/** the newest progress picture of a task, from its events (for the running task card) */
export function latestShot(events: { type: string; text: string }[]): ShotEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== SHOT_EVENT) continue;
    try {
      return JSON.parse(e.text) as ShotEvent;
    } catch {
      /* skip */
    }
  }
  return null;
}
