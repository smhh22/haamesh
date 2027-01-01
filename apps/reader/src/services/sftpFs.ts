/**
 * Desktop SFTP adapter for the sync provider. The Rust side owns the SSH
 * session (password or private key, TOFU host-key pinning, base-folder
 * validation); this module speaks paths below the configured remote base and
 * reconnects once when the server has closed a cached session.
 */
import { type FolderFs, ProviderError } from '@hamesh/sync';
import { isTauriRuntime } from './dataStore';
import { platformCaps } from './platformCaps';

const invokeFs = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
};

export const isSftpAvailable = (): boolean => platformCaps().desktopSync;

export interface SftpConnection {
  host: string;
  port: number;
  username: string;
  password: string;
  keyPath: string;
  /** Private key text (a picked file), so sandboxed devices need no path. */
  keyData: string;
  keyPassphrase: string;
  /** Folder on the server that must already exist. */
  base: string;
}

/** Open an SSH/SFTP session; the Rust side verifies the base folder. */
export const connectSftp = async (connection: SftpConnection): Promise<string> =>
  invokeFs<string>('sftp_connect', {
    host: connection.host,
    port: connection.port,
    username: connection.username,
    password: connection.password || null,
    keyPath: connection.keyPath || null,
    keyData: connection.keyData || null,
    keyPassphrase: connection.keyPassphrase || null,
    base: connection.base || null,
  });

export const disconnectSftp = async (session: string): Promise<void> => {
  if (!isTauriRuntime()) return;
  await invokeFs<null>('sftp_disconnect', { session });
};

/** Servers close idle sessions; retry once with a fresh one. */
const isClosedSession = (error: unknown): boolean =>
  /session closed|channel closed|connection (reset|closed)|broken pipe|unexpected eof|eof/i.test(
    error instanceof Error ? error.message : String(error),
  );

/** FolderFs view of the remote tree rooted at `connection.base`. */
export const createSftpFs = (connection: SftpConnection): FolderFs => {
  let session: string | null = null;
  let opening: Promise<string> | null = null;

  const open = (): Promise<string> => {
    opening ??= connectSftp(connection)
      .then((id) => {
        session = id;
        return id;
      })
      .finally(() => {
        opening = null;
      });
    return opening;
  };

  const invalidate = async (): Promise<void> => {
    const current = session;
    session = null;
    if (current) {
      try {
        await disconnectSftp(current);
      } catch {
        // The session is gone either way.
      }
    }
  };

  const mapError = (error: unknown): Error => {
    const message = error instanceof Error ? error.message : String(error);
    if (/permission denied|auth(?:entication)?\b/i.test(message)) {
      return new ProviderError(message, 'AUTH_FAILED');
    }
    if (/no such file|not found|enoent/i.test(message)) {
      return new ProviderError(message, 'NOT_FOUND');
    }
    if (
      /session|closed|connection|reset|broken pipe|unexpected eof|timeout|refused|unreachable/i.test(
        message,
      )
    ) {
      return new ProviderError(message, 'NETWORK');
    }
    return error instanceof Error ? error : new Error(message);
  };

  const call = async <T>(run: (id: string) => Promise<T>): Promise<T> => {
    const id = session ?? (await open());
    try {
      return await run(id);
    } catch (error) {
      if (!isClosedSession(error)) throw mapError(error);
      await invalidate();
      try {
        return await run(await open());
      } catch (retryError) {
        throw mapError(retryError);
      }
    }
  };

  // Rust owns the base: commands receive paths relative to it and resolve
  // them strictly below it. Never prepend the base here.
  const full = (relative: string): string => relative.replace(/^\/+/, '');

  return {
    async readFile(relative) {
      const path = full(relative);
      const data = await call((id) =>
        invokeFs<number[] | null>('sftp_read', { session: id, path }),
      );
      if (data === null) throw new ProviderError(`ENOENT: ${relative}`, 'NOT_FOUND');
      return new Uint8Array(data);
    },
    /** Missing files resolve to null instead of throwing (saves a probe). */
    async readFileOrNull(relative) {
      const path = full(relative);
      const data = await call((id) =>
        invokeFs<number[] | null>('sftp_read', { session: id, path }),
      );
      return data === null ? null : new Uint8Array(data);
    },
    /** One metadata round trip; null when the path does not exist. */
    async stat(relative) {
      const path = full(relative);
      return call((id) => invokeFs<number | null>('sftp_size', { session: id, path }));
    },
    async writeFile(relative, data) {
      const path = full(relative);
      await call((id) =>
        invokeFs<null>('sftp_write', { session: id, path, data: Array.from(data) }),
      );
    },
    async exists(relative) {
      const path = full(relative);
      return call((id) => invokeFs<boolean>('sftp_exists', { session: id, path }));
    },
    async remove(relative) {
      const path = full(relative);
      await call((id) => invokeFs<null>('sftp_remove', { session: id, path }));
    },
    async list(relative) {
      const path = full(relative);
      return call((id) => invokeFs<string[]>('sftp_list', { session: id, path }));
    },
    async mkdir(relative) {
      const path = full(relative);
      await call((id) => invokeFs<null>('sftp_mkdir', { session: id, path }));
    },
  };
};
