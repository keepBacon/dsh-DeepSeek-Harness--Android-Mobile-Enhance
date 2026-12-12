'use strict';

// Loaded before the runtime's other Node preloads or DSH plugins. The record
// binds Android's Process handle to this launch without hidden Process APIs.
const identityFile = process.env.DSH_ANDROID_HOST_IDENTITY_FILE;
const expectedParent = process.env.DSH_ANDROID_HOST_PARENT_PID;

// NODE_OPTIONS is inherited by Node children and workers; the one-shot record
// must never be overwritten by them.
delete process.env.DSH_ANDROID_HOST_IDENTITY_FILE;
delete process.env.DSH_ANDROID_HOST_PARENT_PID;

if (identityFile) {
  if (!/^\d+$/.test(expectedParent || '') || Number(expectedParent) !== process.ppid) {
    throw new Error('DSH Host identity: unexpected parent process');
  }
  const fs = require('node:fs');
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  if (!stat.startsWith(`${process.pid} (`)) {
    throw new Error('DSH Host identity: invalid process stat');
  }
  // The parent allocated a unique path in its private files directory. Fail
  // closed on a stale record instead of silently binding it to another launch.
  fs.writeFileSync(identityFile, stat, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}
