/**
 * Wire client for the self-hosted Hāmesh server (ADR-0031). Wraps every
 * endpoint the app needs: invite redemption and login, device management,
 * library key bundle get/put, pairing sessions, and health. Network and API
 * failures surface as ServerApiError with the server's stable error code.
 */
import type { FetchLike } from './providers/webdav';
import { normalizeServerUrl } from './serverUrl';

export class ServerApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly currentVersion: number | null;

  constructor(code: string, message: string, status: number, currentVersion: number | null = null) {
    super(message);
    this.name = 'ServerApiError';
    this.code = code;
    this.status = status;
    this.currentVersion = currentVersion;
  }
}

export interface ServerHealth {
  status: string;
  name: string;
  version: string;
}

export interface ServerAuthResult {
  token: string;
  deviceId: string;
  username: string;
}

export interface ServerMe {
  username: string;
  deviceId: string;
  deviceName: string;
}

export interface ServerDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  current: boolean;
}

export interface ServerPairingCreated {
  id: string;
  code: string;
  expiresAt: number;
}

export interface ServerPairingStatus {
  state: string;
  expiresAt: number;
  joiner?: { deviceName: string; publicKey: string };
}

export interface ServerPairingClaim {
  token: string;
  deviceId: string;
  encryptedKey: string;
  nonce: string;
  initiatorPublicKey: string;
  joinerPublicKey: string;
}

interface SendOptions {
  token?: string;
  body?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const send = async (
  baseUrl: string,
  fetchImpl: FetchLike,
  method: string,
  path: string,
  options: SendOptions = {},
): Promise<Response> => {
  const base = normalizeServerUrl(baseUrl);
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  try {
    return await fetchImpl(`${base}${path}`, { method, headers, body });
  } catch (cause) {
    throw new ServerApiError(
      'network_error',
      cause instanceof Error ? cause.message : String(cause),
      0,
    );
  }
};

const ensureOk = async (response: Response): Promise<Response> => {
  if (response.ok) return response;
  let code = `http_${response.status}`;
  let message = `request failed with HTTP ${response.status}`;
  let currentVersion: number | null = null;
  try {
    const parsed: unknown = await response.json();
    if (isRecord(parsed) && isRecord(parsed.error)) {
      if (typeof parsed.error.code === 'string') code = parsed.error.code;
      if (typeof parsed.error.message === 'string') message = parsed.error.message;
      if (typeof parsed.error.currentVersion === 'number') {
        currentVersion = parsed.error.currentVersion;
      }
    }
  } catch {
    // Keep the HTTP status fallback for non-JSON errors.
  }
  throw new ServerApiError(code, message, response.status, currentVersion);
};

const readJsonObject = async (response: Response): Promise<Record<string, unknown>> => {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new ServerApiError('invalid_response', 'server returned invalid JSON', response.status);
  }
  if (!isRecord(parsed)) {
    throw new ServerApiError(
      'invalid_response',
      'server returned an unexpected response',
      response.status,
    );
  }
  return parsed;
};

const requireString = (
  record: Record<string, unknown>,
  key: string,
  response: Response,
): string => {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ServerApiError(
      'invalid_response',
      `server response is missing ${key}`,
      response.status,
    );
  }
  return value;
};

const requireNumber = (
  record: Record<string, unknown>,
  key: string,
  response: Response,
): number => {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ServerApiError(
      'invalid_response',
      `server response is missing ${key}`,
      response.status,
    );
  }
  return value;
};

const requireBoolean = (
  record: Record<string, unknown>,
  key: string,
  response: Response,
): boolean => {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new ServerApiError(
      'invalid_response',
      `server response is missing ${key}`,
      response.status,
    );
  }
  return value;
};

const parseAuthResult = (
  record: Record<string, unknown>,
  response: Response,
): ServerAuthResult => ({
  token: requireString(record, 'token', response),
  deviceId: requireString(record, 'deviceId', response),
  username: requireString(record, 'username', response),
});

export const serverHealth = async (
  baseUrl: string,
  fetchImpl: FetchLike,
): Promise<ServerHealth> => {
  const response = await ensureOk(await send(baseUrl, fetchImpl, 'GET', '/v1/health'));
  const record = await readJsonObject(response);
  return {
    status: requireString(record, 'status', response),
    name: requireString(record, 'name', response),
    version: requireString(record, 'version', response),
  };
};

export const serverLogin = async (
  baseUrl: string,
  fetchImpl: FetchLike,
  input: { username: string; password: string; deviceName: string },
): Promise<ServerAuthResult> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'POST', '/v1/auth/login', { body: input }),
  );
  return parseAuthResult(await readJsonObject(response), response);
};

export const serverRedeemInvite = async (
  baseUrl: string,
  fetchImpl: FetchLike,
  input: { code: string; username: string; password: string; deviceName: string },
): Promise<ServerAuthResult> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'POST', '/v1/invites/redeem', { body: input }),
  );
  return parseAuthResult(await readJsonObject(response), response);
};

export const serverGetLibraryKey = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<{ version: number; bundle: unknown } | null> => {
  const response = await send(baseUrl, fetchImpl, 'GET', '/v1/library/key', { token });
  if (response.status === 404) return null;
  await ensureOk(response);
  const record = await readJsonObject(response);
  const version = requireNumber(record, 'version', response);
  if (!Number.isInteger(version) || version < 1) {
    throw new ServerApiError('invalid_response', 'invalid library key version', response.status);
  }
  if (record.bundle === undefined || record.bundle === null) {
    throw new ServerApiError(
      'invalid_response',
      'server response is missing bundle',
      response.status,
    );
  }
  return { version, bundle: record.bundle };
};

export const serverPutLibraryKey = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  baseVersion: number,
  bundle: unknown,
): Promise<{ version: number }> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'PUT', '/v1/library/key', {
      token,
      body: { baseVersion, bundle },
    }),
  );
  const record = await readJsonObject(response);
  const version = requireNumber(record, 'version', response);
  return { version };
};

export const serverMe = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<ServerMe> => {
  const response = await ensureOk(await send(baseUrl, fetchImpl, 'GET', '/v1/me', { token }));
  const record = await readJsonObject(response);
  return {
    username: requireString(record, 'username', response),
    deviceId: requireString(record, 'deviceId', response),
    deviceName: requireString(record, 'deviceName', response),
  };
};

export const serverChangePassword = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  input: { currentPassword: string; newPassword: string },
): Promise<void> => {
  await ensureOk(
    await send(baseUrl, fetchImpl, 'POST', '/v1/account/password', {
      token,
      body: input,
    }),
  );
};

export const serverListDevices = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
): Promise<ServerDevice[]> => {
  const response = await ensureOk(await send(baseUrl, fetchImpl, 'GET', '/v1/devices', { token }));
  const record = await readJsonObject(response);
  const devices = record.devices;
  if (!Array.isArray(devices)) {
    throw new ServerApiError(
      'invalid_response',
      'server response is missing devices',
      response.status,
    );
  }
  return devices.map((item): ServerDevice => {
    if (!isRecord(item)) {
      throw new ServerApiError('invalid_response', 'invalid device entry', response.status);
    }
    const lastSeenAt = item.lastSeenAt;
    if (lastSeenAt !== null && typeof lastSeenAt !== 'number') {
      throw new ServerApiError('invalid_response', 'invalid device lastSeenAt', response.status);
    }
    return {
      id: requireString(item, 'id', response),
      name: requireString(item, 'name', response),
      createdAt: requireNumber(item, 'createdAt', response),
      lastSeenAt,
      current: requireBoolean(item, 'current', response),
    };
  });
};

export const serverRevokeDevice = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  deviceId: string,
): Promise<void> => {
  await ensureOk(
    await send(baseUrl, fetchImpl, 'DELETE', `/v1/devices/${encodeURIComponent(deviceId)}`, {
      token,
    }),
  );
};

export const serverCreatePairing = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  publicKey: string,
): Promise<ServerPairingCreated> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'POST', '/v1/pairing/sessions', {
      token,
      body: { publicKey },
    }),
  );
  const record = await readJsonObject(response);
  return {
    id: requireString(record, 'id', response),
    code: requireString(record, 'code', response),
    expiresAt: requireNumber(record, 'expiresAt', response),
  };
};

export const serverJoinPairing = async (
  baseUrl: string,
  fetchImpl: FetchLike,
  id: string,
  input: { code: string; deviceName: string; publicKey: string },
): Promise<{ state: string; initiatorPublicKey: string }> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'POST', `/v1/pairing/sessions/${encodeURIComponent(id)}/join`, {
      body: input,
    }),
  );
  const record = await readJsonObject(response);
  return {
    state: requireString(record, 'state', response),
    initiatorPublicKey: requireString(record, 'initiatorPublicKey', response),
  };
};

export const serverGetPairing = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  id: string,
): Promise<ServerPairingStatus> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'GET', `/v1/pairing/sessions/${encodeURIComponent(id)}`, {
      token,
    }),
  );
  const record = await readJsonObject(response);
  const status: ServerPairingStatus = {
    state: requireString(record, 'state', response),
    expiresAt: requireNumber(record, 'expiresAt', response),
  };
  if (record.joiner !== undefined && record.joiner !== null) {
    if (!isRecord(record.joiner)) {
      throw new ServerApiError('invalid_response', 'invalid pairing joiner', response.status);
    }
    status.joiner = {
      deviceName: requireString(record.joiner, 'deviceName', response),
      publicKey: requireString(record.joiner, 'publicKey', response),
    };
  }
  return status;
};

export const serverApprovePairing = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  id: string,
  input: { encryptedKey: string; nonce: string },
): Promise<void> => {
  await ensureOk(
    await send(
      baseUrl,
      fetchImpl,
      'POST',
      `/v1/pairing/sessions/${encodeURIComponent(id)}/approve`,
      { token, body: input },
    ),
  );
};

export const serverClaimPairing = async (
  baseUrl: string,
  fetchImpl: FetchLike,
  id: string,
  code: string,
): Promise<ServerPairingClaim> => {
  const response = await ensureOk(
    await send(baseUrl, fetchImpl, 'POST', `/v1/pairing/sessions/${encodeURIComponent(id)}/claim`, {
      body: { code },
    }),
  );
  const record = await readJsonObject(response);
  return {
    token: requireString(record, 'token', response),
    deviceId: requireString(record, 'deviceId', response),
    encryptedKey: requireString(record, 'encryptedKey', response),
    nonce: requireString(record, 'nonce', response),
    initiatorPublicKey: requireString(record, 'initiatorPublicKey', response),
    joinerPublicKey: requireString(record, 'joinerPublicKey', response),
  };
};

export const serverCancelPairing = async (
  baseUrl: string,
  token: string,
  fetchImpl: FetchLike,
  id: string,
): Promise<void> => {
  await ensureOk(
    await send(baseUrl, fetchImpl, 'DELETE', `/v1/pairing/sessions/${encodeURIComponent(id)}`, {
      token,
    }),
  );
};
