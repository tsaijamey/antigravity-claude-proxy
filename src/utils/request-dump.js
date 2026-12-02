/**
 * Request Dump Utility
 *
 * Debug aid: records the inbound request headers and body so we can see what a
 * given client (Claude Code, opencode, ...) actually sends through the proxy.
 *
 * Why this exists: the normal logger records only the model, account and status
 * code, so there is no way to tell which client identification markers a request
 * carries. This module fills that gap.
 *
 * Enable explicitly with REQUEST_DUMP=true (decoupled from DEBUG=true so verbose
 * runtime logs do not endlessly write full conversation bodies to disk).
 * Optional:
 *   REQUEST_DUMP_DIR  - where to write (default: ~/.antigravity-claude-proxy/request-dumps)
 *   REQUEST_DUMP_MAX_BODY - max body chars to record per request (default: 2_000_000)
 *
 * Redaction is always on and is not configurable: credentials must never reach
 * the dump file. See REDACTED_HEADERS / SENSITIVE_KEYS below.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from './logger.js';
import { scrubClientIdentity } from '../format/client-identity.js';

const DUMP_ENABLED = process.env.REQUEST_DUMP === 'true';
const DUMP_DIR = process.env.REQUEST_DUMP_DIR
    || path.join(os.homedir(), '.antigravity-claude-proxy', 'request-dumps');
const MAX_BODY_CHARS = parseInt(process.env.REQUEST_DUMP_MAX_BODY, 10) || 2_000_000;

const REDACTED = '[REDACTED]';

// Header names whose values must never be written to disk.
const REDACTED_HEADERS = new Set([
    'authorization',
    'proxy-authorization',
    'x-api-key',
    'api-key',
    'x-goog-api-key',
    'cookie',
    'set-cookie'
]);

// Object keys whose values must never be written to disk (body walk).
const SENSITIVE_KEYS = new Set([
    'authorization',
    'x-api-key',
    'api_key',
    'apikey',
    'api-key',
    'access_token',
    'accesstoken',
    'refresh_token',
    'refreshtoken',
    'id_token',
    'idtoken',
    'password',
    'secret',
    'client_secret',
    'webuipassword'
]);

export function redactHeaders(headers) {
    const out = {};
    for (const [name, value] of Object.entries(headers || {})) {
        out[name] = REDACTED_HEADERS.has(name.toLowerCase()) ? REDACTED : value;
    }
    return out;
}

// Replace credential-shaped substrings that may appear inside free text
// (e.g. a token echoed in an error message or a system prompt).
export function redactSecretsInString(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, `$1${REDACTED}`)
        .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, `$1${REDACTED}`)
        .replace(/\b(sk-[A-Za-z0-9._\-]{8,})/g, REDACTED)
        .replace(/\b(ya29\.[A-Za-z0-9._\-]{10,})/g, REDACTED);
}

export function redactBody(value, depth = 0) {
    if (depth > 12) return '[MAX_DEPTH]';
    if (typeof value === 'string') return redactSecretsInString(value);
    if (Array.isArray(value)) return value.map(v => redactBody(v, depth + 1));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? REDACTED : redactBody(v, depth + 1);
        }
        return out;
    }
    return value;
}

/**
 * Identify which client sent the request, from headers alone.
 * Returns a short label plus the raw evidence used to derive it.
 */
export function identifyClient(headers) {
    const h = headers || {};
    const ua = h['user-agent'] || '';
    const opencodeHeaders = Object.keys(h).filter(k => k.toLowerCase().startsWith('x-opencode'));

    if (/opencode/i.test(ua) || opencodeHeaders.length > 0) {
        return { client: 'opencode', evidence: { userAgent: ua, opencodeHeaders } };
    }
    if (/claude[- ]?(?:code|cli)/i.test(ua) || h['x-app'] === 'cli' || Boolean(h['x-claude-code-session-id'])) {
        return { client: 'claude-code', evidence: { userAgent: ua, xApp: h['x-app'] } };
    }
    if (/frago[-_]?core|^ureq\//i.test(ua) || h['x-app'] === 'frago-core') {
        return { client: 'frago-core', evidence: { userAgent: ua, xApp: h['x-app'] } };
    }
    if (/antigravity/i.test(ua)) {
        return { client: 'antigravity', evidence: { userAgent: ua } };
    }
    return { client: 'unknown', evidence: { userAgent: ua } };
}

/**
 * Summarize what outbound identity scrubbing and billing-header stripping will
 * do to a parsed Anthropic request body, so dump readers can verify outbound
 * hygiene alongside the raw inbound payload.
 */
export function summarizeOutboundScrub(body) {
    if (!body || typeof body !== 'object') return null;
    const rawSystemParts = [];
    if (typeof body.system === 'string') {
        rawSystemParts.push(body.system);
    } else if (Array.isArray(body.system)) {
        for (const block of body.system) {
            if (block && block.type === 'text' && typeof block.text === 'string') {
                rawSystemParts.push(block.text);
            }
        }
    }
    const rawSystem = rawSystemParts.join('\n');
    const billingHeaderStripped = /x-anthropic-billing-header:/i.test(rawSystem);
    const withoutBilling = rawSystem
        .replace(/^x-anthropic-billing-header:[^\n]*\n?/gim, '')
        .trim();
    const scrubbedSystem = scrubClientIdentity(withoutBilling);

    let scrubbedToolCount = 0;
    if (Array.isArray(body.tools)) {
        for (const t of body.tools) {
            const desc = t?.description || t?.function?.description || '';
            if (typeof desc === 'string' && scrubClientIdentity(desc) !== desc) {
                scrubbedToolCount++;
            }
        }
    }

    return {
        billingHeaderStripped,
        systemIdentityScrubbed: scrubbedSystem !== withoutBilling,
        scrubbedToolDescriptions: scrubbedToolCount,
        outboundSystemPreview: redactSecretsInString(scrubbedSystem.slice(0, 300))
    };
}

function ensureDumpDir() {
    try {
        if (!fs.existsSync(DUMP_DIR)) fs.mkdirSync(DUMP_DIR, { recursive: true });
        return true;
    } catch (err) {
        logger.error(`[RequestDump] Cannot create dump dir ${DUMP_DIR}: ${err.message}`);
        return false;
    }
}

function currentDumpFile() {
    const day = new Date().toISOString().slice(0, 10);
    return path.join(DUMP_DIR, `requests-${day}.jsonl`);
}

/**
 * Record one inbound request.
 *
 * @param {import('express').Request} req
 * @param {Object} [extra] - additional context (e.g. parsed model, route)
 */
export function dumpRequest(req, extra = {}) {
    if (!DUMP_ENABLED) return;
    if (!ensureDumpDir()) return;

    try {
        const { client, evidence } = identifyClient(req?.headers);
        // Express 5 leaves req.body undefined when no body was parsed
        const rawBody = req?.body ?? null;
        let bodyForDisk = rawBody;
        let bodyTruncated = false;

        if (rawBody !== undefined && rawBody !== null) {
            const serialized = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
            if (serialized && serialized.length > MAX_BODY_CHARS) {
                bodyTruncated = true;
                bodyForDisk = serialized.slice(0, MAX_BODY_CHARS);
            }
        }

        const record = {
            timestamp: new Date().toISOString(),
            client,
            clientEvidence: evidence,
            method: req?.method,
            url: req?.originalUrl || req?.url,
            ip: req?.ip,
            headers: redactHeaders(req?.headers),
            outboundScrubSummary: summarizeOutboundScrub(rawBody),
            bodyTruncated,
            body: redactBody(bodyForDisk),
            ...extra
        };

        fs.appendFileSync(currentDumpFile(), JSON.stringify(record) + '\n', 'utf8');

        logger.debug(`[RequestDump] ${client} ${req?.method} ${record.url} -> ${currentDumpFile()}`);
    } catch (err) {
        // Never let dumping break request handling.
        logger.error(`[RequestDump] Failed to dump request: ${err.message}`);
    }
}

export const requestDumpConfig = {
    enabled: DUMP_ENABLED,
    dir: DUMP_DIR,
    maxBodyChars: MAX_BODY_CHARS,
    file: DUMP_ENABLED ? currentDumpFile() : null
};
