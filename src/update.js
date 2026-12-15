// In-app update: check GitHub Releases, download the build for this OS.
import { createWriteStream, mkdirSync, renameSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

export const REPO = 'visualfizzagency/llmpool';
export function parseVer(v){return String(v||'').replace(/^v/i,'').split('.').map(n=>parseInt(n,10)||0)}
export function isNewer(a,b){const x=parseVer(a),y=parseVer(b);for(let i=0;i<3;i++){if(x[i]!==y[i])return x[i]>y[i]}return false}
export function assetName(platform=process.platform,arch=process.arch){
  if(platform==='win32')return 'llmpool-windows-x64.exe';
  if(platform==='darwin')return arch==='arm64'?'llmpool-macos-arm64':'llmpool-macos-x64';
  return 'llmpool-linux-x64';
}
let cache=null, download={state:'idle'};
export async function checkUpdate(current, fetchFn=fetch){
  if(cache && Date.now()-cache.at<10*60*1000 && cache.current===current) return cache.result;
  const r=await fetchFn(`https://api.github.com/repos/${REPO}/releases/latest`,{headers:{Accept:'application/vnd.github+json','User-Agent':'LLMPool'}});
  if(!r.ok) throw new Error(`Update check failed (${r.status})`);
  const d=await r.json(); const latest=String(d.tag_name||'').replace(/^v/i,'');
  const name=assetName(); const asset=(d.assets||[]).find(a=>a.name===name);
  const result={ok:true,current,latest,updateAvailable:isNewer(latest,current),
    releaseUrl:d.html_url,notes:(d.body||'').slice(0,2000),publishedAt:d.published_at,
    asset:asset?{name:asset.name,size:asset.size,url:asset.browser_download_url}:null};
  cache={at:Date.now(),current,result}; return result;
}
export function downloadStatus(){return download}
export async function startDownload(current){
  if(download.state==='downloading') return download;
  const info=await checkUpdate(current);
  if(!info.updateAvailable) {download={state:'idle',message:'Already up to date'};return download}
  if(!info.asset) throw new Error('No download for this computer in the latest release.');
  const dir=join(homedir(),'Downloads'); mkdirSync(dir,{recursive:true});
  const dest=join(dir,info.asset.name), tmp=dest+'.part';
  download={state:'downloading',version:info.latest,received:0,total:info.asset.size,path:dest};
  (async()=>{try{
    const r=await fetch(info.asset.url,{headers:{'User-Agent':'LLMPool'}});
    if(!r.ok||!r.body) throw new Error(`Download failed (${r.status})`);
    const src=Readable.fromWeb(r.body);
    src.on('data',c=>{download.received+=c.length});
    await pipeline(src,createWriteStream(tmp));
    renameSync(tmp,dest);
    if(process.platform!=='win32') try{chmodSync(dest,0o755)}catch{}
    download={...download,state:'done',message:`Downloaded to ${dest}. Close LLMPool, then open the new file.`};
  }catch(e){download={...download,state:'error',message:e.message}}})();
  return download;
}
