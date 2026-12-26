import { getConfig } from '../core/config.js';
import type { KeyStorageType, ProvenanceSource } from '../core/config.js';
import { version } from '../../package.json';

export interface DecisionPayload {
  id?: string;
  record_type?: 'decision' | 'commit_link';
  workstation_guid?: string;
  timestamp: string;
  decision_summary?: string;
  category?: string;
  deliberation_seconds?: number;
  deliberation_source?: ProvenanceSource;
  commit_sha?: string;
  base_commit_sha?: string;
  patch_id?: string;
  branch?: string;
  lines_added?: number;
  lines_deleted?: number;
  diff_sha256?: string;
  key_storage?: KeyStorageType;
  parent_record_hash?: string;
  record_hash?: string;
  ed25519_signature?: string;
  hmac_signature?: string;
  affected_files?: string[];
  target_decision_id?: string;
  target_patch_id?: string;
}

export interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

const TIMEOUT_MS = 5000;

function apiBase(): string {
  const config = getConfig();
  return (config.apiUrl || process.env.ANCHORGIT_API_URL || 'https://api.anchorgit.com').replace(/\/+$/, '');
}

function isAllowedApiUrl(base: string): boolean {
  try {
    const parsed = new URL(base);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (parsed.protocol === 'http:') {
      return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    }
    return false;
  } catch {
    return false;
  }
}

export type NetworkErrorCode =
  | 'dns'
  | 'timeout'
  | 'tls'
  | 'refused'
  | 'redirect'
  | 'insecure_url'
  | 'other';

export function classifyNetworkError(error: unknown): Exclude<NetworkErrorCode, 'insecure_url'> {
  const err = error as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } } | undefined;
  const code = String(err?.cause?.code || err?.code || '').toUpperCase();
  const msg = `${String(err?.message || '')} ${String(err?.cause?.message || '')}`.toLowerCase();

  if (
    err?.name === 'AbortError' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    msg.includes('timeout') ||
    msg.includes('timed out')
  ) {
    return 'timeout';
  }
  if (code === 'ERR_FETCH_REDIRECT' || msg.includes('redirect')) {
    return 'redirect';
  }
  if (code === 'ECONNREFUSED' || msg.includes('econnrefused')) {
    return 'refused';
  }
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EAI_NODATA' ||
    msg.includes('enotfound') ||
    msg.includes('getaddrinfo')
  ) {
    return 'dns';
  }
  if (
    code.startsWith('ERR_TLS') ||
    code.startsWith('CERT_') ||
    code.includes('SSL') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    msg.includes('certificate') ||
    msg.includes('tls') ||
    msg.includes('ssl')
  ) {
    return 'tls';
  }
  return 'other';
}

export async function apiRequest(
  pathname: string,
  init: RequestInit = {},
  apiKeyOverride?: string
): Promise<ApiResponse> {
  const base = apiBase();
  if (!isAllowedApiUrl(base)) {
    return { status: 0, body: { error: 'insecure_url' } };
  }

  const config = getConfig();
  const apiKey = apiKeyOverride ?? config.apiKey;
  if (!apiKey) {
    return { status: 0, body: { error: 'not_paired' } };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(`${base}${pathname}`, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'User-Agent': `AnchorGit-CLI/${version}`,
        ...(init.headers || {}),
      },
    });

    let body: Record<string, unknown> = {};
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === 'object') {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    return { status: response.status, body, headers };
  } catch (error: any) {
    return {
      status: 0,
      body: { error: classifyNetworkError(error) },
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendDecision(payload: DecisionPayload): Promise<ApiResponse> {
  return apiRequest('/api/v1/decide', {
    method: 'POST',
    body: JSON.stringify({ decision: payload }),
  });
}

export async function getChainHead(workstationGuid: string): Promise<ApiResponse> {
  const q = new URLSearchParams({ workstation_guid: workstationGuid });
  return apiRequest(`/api/v1/chain_head?${q.toString()}`, { method: 'GET' });
}

export async function sendChainStubs(batch: Record<string, unknown>): Promise<ApiResponse> {
  return apiRequest('/api/v1/chain_stubs', {
    method: 'POST',
    body: JSON.stringify({ chain_stubs: batch }),
  });
}

export async function pairWorkstation(
  token: string,
  body: Record<string, unknown>
): Promise<ApiResponse> {
  return apiRequest(
    '/api/v1/pair',
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
    token
  );
}
