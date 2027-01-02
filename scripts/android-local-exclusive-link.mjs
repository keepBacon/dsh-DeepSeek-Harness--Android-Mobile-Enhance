// Local fs-local publication only. The upstream guarded-create operation
// continues to own path validation, cancellation, EEXIST and error mapping.
import { link as androidLocalLink, copyFile as androidLocalCopyFile, open as androidLocalOpen } from 'node:fs/promises'
import { constants as androidLocalConstants } from 'node:fs'

export async function androidLocalExclusiveLink(staged, destination, io = {
  link: androidLocalLink, copyFile: androidLocalCopyFile, open: androidLocalOpen,
}) {
  try {
    await io.link(staged, destination)
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'].includes(error?.code)) throw error
    // Preserve no-replace semantics even when multiple creators race. Unlike
    // rename, COPYFILE_EXCL refuses an existing file or symlink. Do not use
    // this fallback for shared remote/sandbox operations.
    await io.copyFile(staged, destination, androidLocalConstants.COPYFILE_EXCL)
    const handle = await io.open(destination, 'r')
    try { await handle.sync() } finally { await handle.close() }
  }
}
