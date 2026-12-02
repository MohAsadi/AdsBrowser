import type { ProxyConfig } from '../../engine/adapter.js';
import type { Cookie } from '../cookies.js';

/** Importer limits (the xlsx reader keeps its own zip-bomb limits; these bound what we accept on top of it). */
export const IMPORT_LIMITS = {
  maxTextBytes: 6 * 1024 * 1024,
  maxXlsxBytes: 8 * 1024 * 1024,
  maxRows: 2000,
  maxCookiesPerRow: 5000,
  maxCookiesTotal: 50_000,
  maxStartUrls: 10,
  maxNameLength: 200,
  maxCellChars: 32_768,
} as const;

export type ImportFormat = 'adspower' | 'dolphin' | 'multilogin' | 'generic';
export const IMPORT_FORMATS: ImportFormat[] = ['adspower', 'dolphin', 'multilogin', 'generic'];

/** Raised for problems with the FILE as a whole (not one row). `code` lets the API/UI show a tailored message. */
export class ImportError extends Error {
  constructor(message: string, readonly code: 'too_large' | 'unreadable' | 'empty' | 'not_importable' | 'too_many_rows' | 'bad_option' = 'unreadable') {
    super(message);
    this.name = 'ImportError';
  }
}

/** A table cell may never carry secrets in `ignored`/`warnings`: those strings reach the API response and the logs. */
export interface IgnoredField { field: string; reason: string }

export interface FingerprintHints {
  os?: 'windows' | 'macos' | 'linux';
  userAgent?: string;
  screen?: { width: number; height: number; dpr?: number };
  timezone?: string;
  languages?: string[];
  hardwareConcurrency?: number;
  deviceMemory?: number;
  gpuVendor?: string;
  gpuRenderer?: string;
  /** Already a preset id of ours (round trip of our own export). */
  preset?: string;
}

/** One parsed source row, before it is turned into a profile. Contains secrets (proxy password, cookies): kept in memory only. */
export interface ImportRow {
  /** 1-based line / sheet row / record number in the file. */
  line: number;
  name?: string;
  group?: string;
  tags: string[];
  notes?: string;
  proxy?: ProxyConfig;
  startUrls: string[];
  cookies?: Cookie[];
  login?: string;
  email?: string;
  status?: string;
  color?: string;
  hints: FingerprintHints;
  /** Source fields that were understood (names only). */
  mapped: string[];
  /** Source fields present in the row that we do not use (names + reason, never values). */
  ignored: IgnoredField[];
  warnings: string[];
  /** A platform account (login, password, 2FA secret) found in the row: goes to the encrypted accounts store at commit, never into the profile record. */
  account?: ImportAccount;
  /** Account-like secrets found that have NO place in our account store (e.g. a mailbox password, an auth token): dropped. */
  accountsDropped: number;
  /** A fatal row problem: the row is not imported. */
  error?: string;
}

export interface ImportAccount { platform: string; username: string; password?: string; totp?: string; loginUrl?: string }

export type ColumnConfidence = 'verified' | 'assumed' | 'ours';
export interface ColumnReport { header: string; mappedTo: string | null; confidence?: ColumnConfidence; /** Recognised column that is deliberately not imported (reason). */ unused?: string }

export interface ParsedImport {
  format: ImportFormat;
  rows: ImportRow[];
  /** Table sources only: one entry per header, so the UI can show what was mapped / ignored and offer overrides. */
  columns: ColumnReport[];
  /** File-level notes (e.g. "explanatory template row skipped"). */
  notes: string[];
  /** Canonical fields the user may re-map (table sources). */
  fields: string[];
}

export interface ParseOptions {
  /** Header name chosen by the user for a canonical field (overrides the automatic match). */
  columnMap?: Record<string, string>;
  /** Domain for Name=Value cookie strings (they carry none). */
  defaultDomain?: string;
  /** File name (for the cookie-file profile name and the Multilogin zip hint). */
  filename?: string;
}

export interface DetectResult { format: ImportFormat; confidence: 'high' | 'medium' | 'low'; reason: string }

export type { Cookie, ProxyConfig };
