import {get} from 'node:https';

const owner = '[A-Za-z0-9][A-Za-z0-9-]{0,38}';
const repo = '(?![.]{1,2}(?:/|$))[A-Za-z0-9._-]{1,100}';
const pullUrl = new RegExp('^https://github[.]com/('+owner+')/('+repo+')/pull/([1-9][0-9]{0,9})$');
const apiPath = new RegExp('^/(?:repositories/[1-9][0-9]{0,15}|repos/'+owner+'/'+repo+'(?:/pulls/[1-9][0-9]{0,9})?)$');
const maxBytes = 256 * 1024;

export function parseWorkstationPullUrl(url) {
  const match=typeof url==='string'&&pullUrl.exec(url);
  if(!match)throw Object.assign(Error('Enter a GitHub pull request URL.'),{status:400});
  return {owner:match[1],repo:match[2],number:Number(match[3]),url};
}

export function createGitHubWorkTransport(synthetic) {
  const responses=synthetic===undefined?null:JSON.parse(synthetic);
  return async (path,{signal}={}) => {
    if(typeof path!=='string'||!apiPath.test(path))throw Error('Invalid GitHub read path.');
    signal?.throwIfAborted();
    if(responses) {
      if(!Object.hasOwn(responses,path))throw Object.assign(Error('Synthetic response unavailable.'),{status:404});
      return structuredClone(responses[path]);
    }
    return new Promise((resolve,reject)=>{
      const request=get({
        protocol:'https:',hostname:'api.github.com',port:443,path,signal,agent:false,
        headers:{Accept:'application/vnd.github+json','User-Agent':'CydeWorks-AI',
          'X-GitHub-Api-Version':'2022-11-28'}
      },response=>{
        if(response.statusCode!==200) {
          response.destroy();
          reject(Object.assign(Error('GitHub read did not complete.'),{status:response.statusCode}));
          return;
        }
        const buffers=[];
        let bytes=0;
        response.on('data',chunk=>{
          bytes+=chunk.length;
          if(bytes>maxBytes) {
            response.destroy(Error('GitHub response exceeded its size limit.'));
            return;
          }
          buffers.push(chunk);
        });
        response.once('error',reject);
        response.once('end',()=>{
          try { resolve(JSON.parse(Buffer.concat(buffers).toString('utf8'))); }
          catch { reject(Error('GitHub returned an invalid response.')); }
        });
      });
      request.once('error',reject);
    });
  };
}
