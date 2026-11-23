import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,readdirSync} from 'node:fs';
import {basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('.',import.meta.url));
const read=(directory,name)=>{
  if (typeof name!=='string' || !name || basename(name)!==name || name.includes('\\') || name.includes('/'))
    throw Error('Invalid manifest path.');
  const path=join(directory,name);
  if (!lstatSync(path).isFile()) throw Error('Expected a regular snapshot file.');
  return readFileSync(path);
};
const traces=JSON.parse(read(root,'feature-traces.json')).files;
let projects=0, sources=0, notices=0, referenceOnly=0;
for (const dir of readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory())) {
  const directory=join(root,dir.name);
  const manifest=JSON.parse(read(directory,'source.json'));
  if (!/^[a-f0-9]{40}$/.test(manifest.commit)) throw Error('Invalid upstream revision.');
  const prefix='https://github.com/'+manifest.repository+'/blob/'+manifest.commit+'/';
  const locals=new Set();
  for (const entry of [...manifest.files,...manifest.attribution]) {
    if (!entry.permalink.startsWith(prefix)) throw Error('Upstream link is not pinned.');
    if (entry.local===null) {referenceOnly++;continue;}
    const bytes=read(directory,entry.local);
    if (bytes.length!==entry.bytes || createHash('sha256').update(bytes).digest('hex')!==entry.sha256 ||
        locals.has(entry.local)) throw Error('Source or notice mismatch in '+dir.name);
    locals.add(entry.local);
    if (entry.local.endsWith('.source')) {
      sources++;
      const record=traces.find(x=>x.project===dir.name&&x.path===entry.path);
      if (record?.sha256!==entry.sha256 || !record.references.length) throw Error('Missing source trace.');
      const lines=bytes.toString('utf8').split(/\r?\n/);
      for (const ref of record.references) {
        if(!lines[ref.line-1]?.includes(ref.symbol) || ref.url!==entry.permalink+'#L'+ref.line)
          throw Error('Incorrect source location in '+dir.name);
      }
    } else notices++;
  }
  if (manifest.files.some(x=>x.local) && !locals.has('LICENSE.upstream.txt')) throw Error('Missing upstream license.');
  for (const name of readdirSync(directory)) if(name!=='source.json'&&!locals.has(name)) throw Error('Unrecorded file '+name);
  projects++;
}
if(traces.length!==sources)throw Error('Trace and source counts differ.');
const modules = JSON.parse(read(root,'module-traces.json')).records;
const tracedModules = new Set();
for (const record of modules) {
  if (!traces.some(file => file.project === record.project && basename(file.path) === record.file))
    throw Error('Module trace is missing its pinned source.');
  if (record.error !== null || !/^ev_[a-f0-9]{64}$/.test(record.analysis) ||
      !/^ev_[a-f0-9]{64}$/.test(record.trace) || !(record.summary?.matched_seeds > 0))
    throw Error('Module analysis or feature trace is incomplete.');
  const key = record.project + '/' + record.file;
  if (tracedModules.has(key)) throw Error('Duplicate module trace.');
  tracedModules.add(key);
}
console.log(JSON.stringify({projects,sources,licensesAndNotices:notices,referenceOnly,moduleTraces:modules.length,verified:true}));
