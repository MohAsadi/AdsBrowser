import type { Profile } from '../store/profileStore.js';
import { formatProxy } from '../proxy/parse.js';
import { writeXlsx } from './xlsxWriter.js';

/**
 * Profile list export/template. The columns are header names the bulk importer understands (data/bulkImport.ts aliases), so the
 * file round-trips through POST /v1/profiles/import (create-only: it never updates existing profiles).
 */
export const EXPORT_COLUMNS = ['name', 'folder', 'tags', 'notes', 'os', 'preset', 'proxy', 'startUrls', 'login', 'email', 'status', 'color'] as const;
export type ExportColumn = (typeof EXPORT_COLUMNS)[number];

/** Spreadsheet formula-injection guard: a text cell starting with = + - @ TAB CR is prefixed with an apostrophe (the importer strips it again). */
export function safeCell(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

export function profileRow(p: Profile, includeProxyPassword: boolean): string[] {
  const cells: Record<ExportColumn, string> = {
    name: p.name, folder: p.group ?? '', tags: (p.tags ?? []).join(';'), notes: p.notes ?? '', os: p.fingerprint?.os ?? '',
    preset: p.fingerprint?.preset ?? '', proxy: p.proxy ? formatProxy(p.proxy, includeProxyPassword) : '',
    startUrls: (p.startPages ?? []).join(' '), login: '', email: '', status: p.status ?? '', color: p.color ?? '',
  };
  return EXPORT_COLUMNS.map((c) => safeCell(cells[c]));
}

/** Example rows for the downloadable template (no real hosts/credentials; macros show the naming feature). */
export function templateRows(): string[][] {
  return [
    [...EXPORT_COLUMNS],
    ['Shop {{COUNT.ID}}', 'Clients/Acme', 'shop;eu', 'Main store account', 'windows', '', 'http://user:pass@proxy.example.net:8080', 'https://example.com', '', '', '', '#3b82f6'],
    ['Reseller {{COUNT.ID}}', 'Clients', 'resale', '', 'macos', '', '', '', '', '', '', ''],
  ];
}

export function toCsv(rows: string[][]): string {
  const q = (v: string) => (/[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  return '﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
}

export function buildExport(rows: string[][], format: 'csv' | 'xlsx'): { filename: string; mime: string; csv?: string; xlsx?: string } {
  if (format === 'xlsx') return { filename: 'profiles.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx: writeXlsx(rows).toString('base64') };
  return { filename: 'profiles.csv', mime: 'text/csv', csv: toCsv(rows) };
}
