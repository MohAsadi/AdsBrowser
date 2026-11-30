#!/usr/bin/env node
import { ApiClient, DEFAULT_URL } from '../cli/client.js';
import { createMcpServer, type AccessLevel } from './server.js';

const key = process.env.ABX_API_KEY;
if (!key) { process.stderr.write('ABX_API_KEY is required\n'); process.exit(2); }
const access = (process.env.ABX_MCP_ACCESS ?? 'readwrite') as AccessLevel;
if (!['read', 'readwrite', 'full'].includes(access)) { process.stderr.write('ABX_MCP_ACCESS must be read|readwrite|full\n'); process.exit(2); }

const allowSecrets = process.env.ABX_MCP_ALLOW_SECRETS === '1';
if (allowSecrets && access !== 'full') process.stderr.write('note: ABX_MCP_ALLOW_SECRETS=1 has no effect unless ABX_MCP_ACCESS=full\n');
const server = createMcpServer({ client: new ApiClient({ baseUrl: process.env.ABX_API_URL ?? DEFAULT_URL, apiKey: key }), access, allowSecrets });
server.serve().then(() => process.exit(0));
