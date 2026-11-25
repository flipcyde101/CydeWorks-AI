const args=process.argv.slice(2);
const demo=args.length===1 && args[0]==='--demo';
if (args.length && !demo) throw Error('Use npm start for Work or npm run demo for the fixture.');
if (demo) {
  Object.assign(process.env,{BFE_DEMO:'1',BFE_UI:'experience',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:'f'.repeat(64),
    BFE_STAGING_RUNNER:'0',BFE_PORT:process.env.BFE_PORT??'15392'});
} else {
  process.env.BFE_UI??='experience';
}
await import('./server.mjs');
