import path from 'node:path';

/** The data folder: an explicit path, or `data` in the working directory. */
export function dataDirectory(explicit?: string) {
  return path.resolve(explicit ?? 'data');
}
