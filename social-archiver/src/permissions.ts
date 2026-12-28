/**
 * The archive is served by other apps (nginx) running as other users, so every
 * folder the archiver creates must be 755 and every file 644, whatever umask
 * the container starts with. With umask 022 the default modes (777 for folders,
 * 666 for files) give exactly that, for `mkdir`, `writeFile` and `.partial`
 * folders alike, and for the thumbnails. Existing entries are not touched.
 */
export const ARCHIVE_UMASK = 0o022;

export function applyArchiveUmask(): void {
  process.umask(ARCHIVE_UMASK);
}
