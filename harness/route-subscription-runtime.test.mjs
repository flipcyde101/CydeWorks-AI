import test from 'node:test';
import assert from 'node:assert/strict';
import {subscriptionRuntimeBase} from './route-subscription-runtime.mjs';

test('legacy C: state cannot redirect the new native runtime away from the D: code root',async()=>{
  const options={platform:'win32',codeRoot:'D:\\Codex\\Projects\\CydeWorks\\harness',
    legacyState:'C:\\Users\\owner\\legacy-state',canonicalize:async path=>path};
  assert.equal(await subscriptionRuntimeBase(options),options.codeRoot);
  await assert.rejects(subscriptionRuntimeBase({...options,configuredRoot:'C:\\Users\\owner\\runtime'}));
  await assert.rejects(subscriptionRuntimeBase({...options,configuredRoot:'D:\\OneDrive\\runtime'}));
  await assert.rejects(subscriptionRuntimeBase({...options,configuredRoot:'D:\\OneDrive - Personal\\runtime'}));
  await assert.rejects(subscriptionRuntimeBase({...options,canonicalize:async()=> 'C:\\redirected'}));
  assert.equal(await subscriptionRuntimeBase({...options,configuredRoot:'D:\\Approved\\runtime'}),'D:\\Approved\\runtime');
});
