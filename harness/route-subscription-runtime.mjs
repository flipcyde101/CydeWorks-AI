import {realpath} from 'node:fs/promises';
import {isAbsolute,resolve,win32} from 'node:path';

// The legacy database path is deliberately not an input to this choice.
export async function subscriptionRuntimeBase({codeRoot,configuredRoot,testRoot,inMemory=false,
  platform=process.platform,canonicalize=realpath}={}) {
  if (inMemory) {
    if (typeof testRoot!=='string' || !isAbsolute(testRoot) || configuredRoot!==undefined)
      throw Error('An isolated test runtime directory is required.');
    return canonicalize(resolve(testRoot));
  }
  if (testRoot!==undefined || platform!=='win32') throw Error('Native subscription runtime is unavailable.');
  const candidate=configuredRoot ?? codeRoot;
  const allowed=path=>typeof path==='string' && win32.isAbsolute(path) &&
    /^d:\\/i.test(win32.resolve(path)) && !/(?:^|\\)onedrive[^\\]*(?:\\|$)/i.test(win32.resolve(path));
  if (!allowed(candidate)) throw Error('The native subscription runtime requires an approved D: directory.');
  const actual=await canonicalize(candidate);
  if (!allowed(actual)) throw Error('The native subscription runtime resolves outside the approved D: directory.');
  return actual;
}
