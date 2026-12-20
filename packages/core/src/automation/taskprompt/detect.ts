/**
 * CAPTCHA / consent-wall / blocked-page detection (pure, text + URL heuristics over a page snapshot).
 * DELIBERATE RULE: when something is detected the task runner PAUSES the profile ("needs_human") and sends no further input. It never
 * attempts to solve, bypass or click a CAPTCHA, a "verify you are human" widget, a consent button or a block page.
 */
import { CAPTCHA_SELECTOR } from '../humanize/probe.js';

export interface PageSnapshot { url: string; title: string; text: string; frames: string[]; captchaEl: boolean; ready?: string }
export type BlockKind = 'captcha' | 'consent' | 'blocked';
export interface BlockInfo { kind: BlockKind; reason: string }

/** The script that collects the snapshot (runs in the isolated world; reads only). */
export const SNAPSHOT_SCRIPT = `({ url: location.href, title: document.title || '', text: ((document.body && document.body.innerText) || '').slice(0, 4000), frames: Array.from(document.querySelectorAll('iframe')).map((f) => f.src || '').slice(0, 20), captchaEl: !!document.querySelector(${JSON.stringify(CAPTCHA_SELECTOR.replace(/, \[class\*="captcha" i\]|, \[id\^="captcha"\]/g, ''))}), ready: document.readyState })`;

const CAPTCHA_TEXT = /unusual traffic|not a robot|verify (?:that )?you(?:'| a)?re? (?:a )?human|verify you are human|confirm you(?:'| a)?re? (?:a )?human|are you a robot|automated queries|checking your browser before|checking if the site connection is secure|please complete the security check|press (?:&|and) hold|human verification|security check to access/i;
const BLOCK_TEXT = /access denied|you have been blocked|sorry, you have been blocked|error 1020|request blocked|your ip (?:address )?has been|temporarily blocked|403 forbidden|too many requests|rate limit exceeded|automated access is not permitted/i;
const CONSENT_TEXT = /before you continue to (?:google|youtube|bing)|bevor sie zu google|avant de continuer sur google/i;

export function detectBlock(s: PageSnapshot): BlockInfo | undefined {
  let host = '', path = '';
  try { const u = new URL(s.url); host = u.hostname.toLowerCase(); path = u.pathname; } catch { /* about:blank etc. */ }
  if (/^(?:www\.)?google\.[a-z.]+$/.test(host) && /^\/sorry\//.test(path)) return { kind: 'captcha', reason: 'Google "unusual traffic" page (google.com/sorry)' };
  if (/(^|\/)captcha(\/|$|\?)|\/recaptcha\//i.test(path)) return { kind: 'captcha', reason: 'CAPTCHA page address' };
  if (s.frames.some((f) => /recaptcha|hcaptcha|challenges\.cloudflare\.com|arkoselabs|funcaptcha/i.test(f))) return { kind: 'captcha', reason: 'CAPTCHA frame on the page' };
  if (s.captchaEl) return { kind: 'captcha', reason: 'CAPTCHA widget on the page' };
  const head = `${s.title}\n${s.text}`;
  if (CAPTCHA_TEXT.test(head)) return { kind: 'captcha', reason: 'The page asks to verify that you are human' };
  if (/^just a moment\.{0,3}$/i.test(s.title.trim()) && /cloudflare|checking/i.test(s.text)) return { kind: 'captcha', reason: 'Bot check page (waiting room)' };
  if (/^consent\./.test(host) || /\/consent(?:\/|$|\?)/i.test(path) || CONSENT_TEXT.test(head)) return { kind: 'consent', reason: 'Cookie / consent wall that needs your choice' };
  if (s.text.length < 2500 && BLOCK_TEXT.test(head)) return { kind: 'blocked', reason: 'The site shows a block / access-denied page' };
  return undefined;
}
