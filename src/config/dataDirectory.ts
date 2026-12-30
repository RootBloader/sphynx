import path from 'node:path';

/** The data folder: an explicit path, `SPHYNX_DATA_DIR`, or `data` in the working directory. */
export function dataDirectory(explicit?: string) {
  return path.resolve(explicit ?? (process.env.SPHYNX_DATA_DIR || 'data'));
}
