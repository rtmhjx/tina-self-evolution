/** Path to the local record associated with the completed desktop build. */
export function recordBuild(options: {
  platform: 'win32' | 'linux';
  arch: string;
  packed: string;
  dist: string;
}): string;
